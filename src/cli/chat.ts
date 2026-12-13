/**
 * `npm run chat`: talk to the agent in your terminal, using the same memory, skills, knowledge
 * index, MCP tools and approval flow as the Slack bot. Great for development and demos.
 *
 * Commands: /memory  /forget <id>  /skills  /tools  /trace  /usage  /dream  /new  /exit
 */
import './quiet.js';
import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { bootstrap } from '../bootstrap.js';
import { runAgent } from '../agent/runtime.js';
import { resetSession, sessionIdFor } from '../agent/session.js';
import { config, requireLLM } from '../config/index.js';
import { refreshProjectBudget } from '../llm/client.js';
import { getBlock } from '../memory/blocks.js';
import { dream } from '../memory/consolidator.js';
import { flushExtractions } from '../memory/extractor.js';
import { deleteMemory, listMemories } from '../memory/store.js';
import { mcpStatus, shutdownMCP } from '../mcp/manager.js';
import { formatTrace } from '../observability/tracer.js';
import { formatUsageReport, formatUsd } from '../observability/usage.js';
import { listSkills } from '../skills/index.js';
import { registry } from '../tools/registry.js';

const c = {
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
};

async function main(): Promise<void> {
  requireLLM();
  await bootstrap({ mcp: true, slackWeb: true });
  const rl = createInterface({ input, output });
  const userId = config.cliUserId;
  const sessionId = sessionIdFor({ userId, channelId: null, threadTs: null, surface: 'cli' });
  let lastRun: string | null = null;

  console.log(c.bold(`\n🧠 ${config.botName}: terminal chat`) + c.dim(`  (model ${config.llm.agentModel}, ${registry.list().length} tools${mcpStatus().length ? `, MCP: ${mcpStatus().map((s) => s.name).join(', ')}` : ''})`));
  console.log(c.dim('Commands: /memory /forget <id> /skills /tools /trace /usage /dream /new /exit\n'));

  let inputClosed = false;
  rl.once('close', () => (inputClosed = true));
  for (;;) {
    if (inputClosed) break; // stdin ended (Ctrl-D, or piped input ran out)
    let line: string;
    try {
      line = (await rl.question(c.cyan('you › '))).trim();
    } catch {
      break;
    }
    if (!line) continue;
    if (line === '/exit' || line === '/quit') break;
    if (line === '/new') {
      resetSession(sessionId);
      console.log(c.dim('Started a new conversation.\n'));
      continue;
    }
    if (line === '/memory') {
      console.log(c.bold('Profile:'), getBlock('human', { userId }) || c.dim('(empty)'));
      for (const m of listMemories('user', userId, { limit: 30 })) console.log(`  ${c.dim(m.id)} [${m.kind}] ${m.content}`);
      console.log();
      continue;
    }
    if (line.startsWith('/forget ')) {
      console.log(deleteMemory(line.slice(8).trim()) ? c.green('Deleted.\n') : c.red('Not found.\n'));
      continue;
    }
    if (line === '/skills') {
      for (const s of listSkills()) console.log(`  ${c.bold(s.name)}: ${s.description}`);
      console.log();
      continue;
    }
    if (line === '/tools') {
      for (const t of registry.list()) console.log(`  ${t.name.padEnd(36)} ${c.dim(`[${t.risk}${t.deferred ? ', deferred' : ''}] ${t.category}`)}`);
      console.log();
      continue;
    }
    if (line === '/usage') {
      await refreshProjectBudget();
      for (const l of formatUsageReport({ admin: true, userId, mention: (id) => id })) console.log(`  ${l.replace(/\*/g, '').replace(/`/g, '')}`);
      console.log();
      continue;
    }
    if (line === '/trace') {
      console.log(lastRun ? formatTrace(lastRun) : c.dim('No runs yet.'), '\n');
      continue;
    }
    if (line === '/dream') {
      console.log(c.dim('🌙 dreaming…'));
      await flushExtractions();
      const r = await dream();
      console.log(r ? c.green(r.summary) : c.dim('Already running.'), '\n');
      continue;
    }

    const controller = new AbortController();
    const onSigint = () => controller.abort(new Error('Stopped by user'));
    process.once('SIGINT', onSigint);
    process.stdout.write(c.bold(`\n${config.botName} › `));
    let atLineStart = false;
    const result = await runAgent({
      input: line,
      sessionId,
      signal: controller.signal,
      trigger: 'cli',
      identity: {
        userId,
        userName: process.env.USER ?? 'You',
        channelId: null,
        channelName: null,
        threadTs: null,
        teamId: null,
        isDM: true,
        isPrivateChannel: false,
        timezone: config.timezone,
        surface: 'cli',
        isAdmin: true,
      },
      onEvent: (e) => {
        if (e.type === 'text') {
          process.stdout.write(e.delta);
          atLineStart = e.delta.endsWith('\n');
        } else if (e.type === 'tool_start') {
          process.stdout.write(`${atLineStart ? '' : '\n'}${c.dim(`  ⚙ ${e.label}…`)}\n`);
          atLineStart = true;
        } else if (e.type === 'tool_end' && !e.ok) {
          process.stdout.write(c.yellow(`  ⚠ ${e.name}: ${e.summary.slice(0, 120)}\n`));
        } else if (e.type === 'memory' && e.action !== 'recalled') {
          process.stdout.write(c.dim(`  💾 memory ${e.action}\n`));
        }
      },
      approve: async (tool, req) => {
        process.stdout.write(`\n${c.yellow(`✋ ${req.title}`)}\n${c.dim(req.detail)}\n`);
        const answer = (await rl.question(c.yellow(`Allow ${tool}? [y/N] `))).trim().toLowerCase();
        return answer === 'y' || answer === 'yes';
      },
    });
    process.removeListener('SIGINT', onSigint);
    lastRun = result.runId;
    if (result.status !== 'ok') console.log(c.red(`\n⚠ ${result.error}`));
    const links = result.citations.filter((x) => x.url).slice(0, 5);
    if (links.length) console.log(c.dim(`\n📎 ${links.map((l) => `${l.title} <${l.url}>`).join('  ·  ')}`));
    console.log(c.dim(`\n${result.memoriesUsed ? `🧠 ${result.memoriesUsed} memories · ` : ''}${result.toolsUsed.length ? `🔧 ${[...new Set(result.toolsUsed)].join(', ')} · ` : ''}${(result.durationMs / 1000).toFixed(1)}s · ${result.usage.promptTokens + result.usage.completionTokens} tokens · ${formatUsd(result.costUsd)}\n`));
  }

  rl.close();
  console.log(c.dim('Saving memories…'));
  await flushExtractions();
  await shutdownMCP();
  process.exit(0);
}

main().catch((error) => {
  console.error(c.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
  process.exit(1);
});
