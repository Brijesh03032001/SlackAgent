/**
 * ClawdBot: entry point.
 *
 * Boot order: config → database → tools (+ MCP) → Slack → knowledge indexer → scheduler → ambient.
 */
import { bootstrap } from './bootstrap.js';
import { config, requireLLM } from './config/index.js';
import { closeDb, getDb } from './db/index.js';
import { startIndexer, stopIndexer } from './knowledge/indexer.js';
import { getCreateAI } from './llm/client.js';
import { createLogger, errMsg } from './logger.js';
import { shutdownMCP } from './mcp/manager.js';
import { flushExtractions } from './memory/extractor.js';
import { backfillMemoryEmbeddings } from './memory/store.js';
import { setBudgetNotifier } from './observability/usage.js';
import { setPoster, startScheduler, stopScheduler } from './scheduler/index.js';
import { startAmbient, stopAmbient } from './slack/ambient.js';
import { startSlack, stopSlack } from './slack/app.js';
import { denyAllPending } from './slack/approvals.js';
import { registry } from './tools/registry.js';

const log = createLogger('main');

async function main(): Promise<void> {
  log.info(`Starting ${config.botName} v3…`);
  requireLLM();
  await bootstrap({ mcp: true });

  // Validate the model early (non-fatal: some tokens can't list models).
  getCreateAI()
    .listModels()
    .then((models) => {
      for (const m of new Set([config.llm.agentModel, config.llm.fastModel])) {
        if (models.length && m !== 'defaults' && !models.includes(m)) {
          log.warn(`Model "${m}" is not in your CreateAI model list. Run \`npm run doctor\` to see available models.`);
        }
      }
    })
    .catch((e) => log.debug(`Model listing unavailable: ${errMsg(e)}`));

  if (config.security.dmPolicy !== 'open' && config.security.adminUsers.length === 0) {
    log.warn('DM_POLICY is "' + config.security.dmPolicy + '" but ADMIN_USERS is empty: nobody can approve DM access. Add your Slack member ID to ADMIN_USERS.');
  }

  const web = await startSlack();

  setPoster(async ({ channel, threadTs, text, blocks }) => {
    await web.chat.postMessage({ channel, thread_ts: threadTs ?? undefined, text: text.slice(0, 3000), blocks: blocks as never, unfurl_links: false });
  });
  // Budget warnings go to the admins by DM (once per day / month per threshold).
  setBudgetNotifier(async (text) => {
    for (const admin of config.security.adminUsers) {
      await web.chat.postMessage({ channel: admin, text }).catch((e) => log.warn(`Budget notice to ${admin} failed: ${errMsg(e)}`));
    }
  });

  if (config.features.knowledge) startIndexer();
  startScheduler();
  startAmbient(web);
  void backfillMemoryEmbeddings().catch(() => undefined);

  const tools = registry.list();
  log.info('──────────────────────────────────────────────');
  log.info(`🚀 ${config.botName} is live`);
  log.info(`   model        ${config.llm.agentModel} (background ${config.llm.fastModel})`);
  log.info(`   createai     ${config.llm.baseUrl} · API mode ${config.llm.apiMode}`);
  log.info(`   tools        ${tools.length} (${tools.filter((t) => t.source === 'mcp').length} via MCP)`);
  log.info(`   memory       ${config.features.memory ? 'on' : 'off'} · knowledge ${config.features.knowledge ? 'on' : 'off'} · ambient ${config.features.ambient ? 'opt-in per channel' : 'off'}`);
  log.info(`   approvals    ${config.security.approvalMode} · DM policy ${config.security.dmPolicy}`);
  log.info(`   budget       ${config.budget.dailyUsd ? `$${config.budget.dailyUsd}/day` : 'no daily limit'} · ${config.budget.userDailyUsd ? `$${config.budget.userDailyUsd}/person` : 'no per-person limit'} · background pauses at ${config.budget.backgroundPercent}%`);
  log.info(`   database     ${config.storage.databasePath} (schema v${getDb().pragma('user_version', { simple: true })})`);
  log.info('──────────────────────────────────────────────');
}

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info(`${signal} received — shutting down…`);
  const force = setTimeout(() => process.exit(1), 15_000);
  force.unref();
  try {
    denyAllPending();
    stopAmbient();
    stopScheduler();
    stopIndexer();
    await stopSlack();
    await flushExtractions();
    await shutdownMCP();
    closeDb();
    log.info('Bye 👋');
    process.exit(0);
  } catch (error) {
    log.error(`Shutdown error: ${errMsg(error)}`);
    process.exit(1);
  }
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('unhandledRejection', (reason) => log.error(`Unhandled rejection: ${errMsg(reason)}`));
process.on('uncaughtException', (error) => {
  log.error(`Uncaught exception: ${error.stack ?? error.message}`);
  void shutdown('uncaughtException');
});

main().catch((error) => {
  log.error(`Failed to start: ${errMsg(error)}`);
  process.exit(1);
});
