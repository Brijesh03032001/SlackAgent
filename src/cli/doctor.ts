/**
 * `npm run doctor`: checks every dependency and tells you exactly what to fix.
 *   - CreateAI token, model list, both chat APIs (/v1 and /query), tool calling, streaming,
 *     embeddings, reranker
 *   - Slack tokens and scopes
 *   - database, skills, MCP servers
 */
import './quiet.js';
import { config } from '../config/index.js';
import { initDb } from '../db/index.js';
import { CreateAIClient } from '../llm/client.js';
import { CreateAIQueryClient } from '../llm/query-client.js';
import { projectBudget } from '../observability/usage.js';
import { rerank } from '../llm/rerank.js';
import { initMCP, mcpStatus, shutdownMCP } from '../mcp/manager.js';
import { listSkills } from '../skills/index.js';

const ok = (s: string) => console.log(`  \x1b[32m✔\x1b[0m ${s}`);
const warn = (s: string) => console.log(`  \x1b[33m!\x1b[0m ${s}`);
const bad = (s: string) => console.log(`  \x1b[31m✘\x1b[0m ${s}`);
const head = (s: string) => console.log(`\n\x1b[1m${s}\x1b[0m`);
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Reads the token's type and expiry from its JWT claims. Never prints the token itself. */
function describeToken(token: string): { kind?: string; expires?: Date } {
  const parts = token.split('.');
  if (parts.length !== 3) return {};
  try {
    const claims = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as { type?: unknown; exp?: unknown };
    return {
      kind: typeof claims.type === 'string' ? claims.type : undefined,
      expires: typeof claims.exp === 'number' ? new Date(claims.exp * 1000) : undefined,
    };
  } catch {
    return {};
  }
}

async function main(): Promise<void> {
  console.log(`\x1b[1m🩺 ${config.botName} doctor\x1b[0m`);

  head('CreateAI');
  if (!config.llm.apiKey) {
    bad('CREATEAI_ACCESS_TOKEN is not set. Request a service token in CreateAI (Project → Profile → API Keys) and add it to .env');
  } else {
    initDb(config.storage.databasePath); // /query responses record the project budget here
    const token = describeToken(config.llm.apiKey);
    if (token.kind === 'service') ok(`Token: project service token${token.expires ? `, expires ${token.expires.toISOString().slice(0, 10)}` : ', no expiry'}`);
    else if (token.kind) warn(`Token type "${token.kind}"${token.kind === 'web' ? ' (expires after 24 h; a service token is better for a bot)' : ''}`);
    else ok('Token set');
    if (token.expires && token.expires.getTime() < Date.now()) bad(`Token expired on ${token.expires.toISOString()}`);
    console.log(`    Gateway ${config.llm.baseUrl} · /query at ${config.llm.queryUrl} · API mode ${config.llm.apiMode}`);

    const llm = new CreateAIClient();
    let models: string[] = [];
    try {
      models = await llm.listModels();
      ok(`${models.length} models available to this token`);
      const claude = models.filter((m) => /claude|anthropic/i.test(m));
      if (claude.length) console.log(`    Claude models: ${claude.join(', ')}`);
      const embed = models.filter((m) => /te3|ada|titan|gecko|embed/i.test(m));
      if (embed.length) console.log(`    Embedding models: ${embed.join(', ')}`);
      if (process.argv.includes('--models')) console.log(`    All: ${models.join(', ')}`);
      const check = (label: string, envName: string, model: string) => {
        if (model === 'defaults') return ok(`${label}: project default model`);
        models.includes(model) ? ok(`${label}: ${model}`) : bad(`${label} "${model}" is not in your model list. Set ${envName} in .env`);
      };
      check('Agent model', 'AGENT_MODEL', config.llm.agentModel);
      if (config.llm.fastModel !== config.llm.agentModel) check('Background model', 'FAST_MODEL', config.llm.fastModel);
      check('Embedding model', 'EMBEDDING_MODEL', config.llm.embeddingModel);
    } catch (e) {
      warn(`Could not list models (${msg(e)}); continuing`);
    }

    const tool = { name: 'get_weather', description: 'Get weather for a city', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } };
    const ask = { role: 'user' as const, content: 'What is the weather in Tempe? Use the tool.' };

    head('CreateAI · OpenAI-compatible /v1 (preferred)');
    try {
      const r = await llm.chat({ model: config.llm.agentModel, messages: [{ role: 'user', content: 'Reply with exactly: pong' }], maxTokens: 60 });
      ok(`Chat with ${config.llm.agentModel}: "${r.text.trim().slice(0, 40)}" (${r.latencyMs} ms)`);
    } catch (e) {
      bad(`Chat failed: ${msg(e)}`);
    }
    try {
      const r = await llm.chat({ model: config.llm.agentModel, messages: [ask], tools: [tool], maxTokens: 300 });
      const call = r.toolCalls[0];
      if (!call) {
        warn(`Model answered without calling the tool: "${r.text.slice(0, 80)}"`);
      } else {
        ok(`Tool calling works (called ${call.name} with ${call.arguments})`);
        // The step-limit path: tool history, then an answer with tools forbidden.
        const final = await llm.chat({
          model: config.llm.agentModel,
          messages: [ask, { role: 'assistant', content: null, tool_calls: [{ id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments } }] }, { role: 'tool', tool_call_id: call.id, content: '{"forecast":"sunny, 31°C"}' }],
          tools: [tool],
          toolChoice: 'none',
          maxTokens: 300,
        });
        final.text.trim() ? ok(`Answer after tool results, tools off: "${final.text.trim().slice(0, 60)}"`) : warn('Answer after tool results was empty');
      }
    } catch (e) {
      bad(`Tool calling failed: ${msg(e)}`);
    }
    try {
      let chunks = 0;
      await llm.chat({ model: config.llm.agentModel, messages: [{ role: 'user', content: 'Count from 1 to 10.' }], maxTokens: 100, onText: () => chunks++ });
      chunks > 1 ? ok(`Streaming works (${chunks} chunks)`) : warn('Streaming returned a single chunk (gateway may buffer). Responses will still work.');
    } catch (e) {
      warn(`Streaming failed (${msg(e)}); the bot will fall back to non-streaming`);
    }

    head('CreateAI · native /query (fallback)');
    try {
      const q = new CreateAIQueryClient();
      const r = await q.chat({ model: config.llm.agentModel, messages: [{ role: 'user', content: 'Reply with exactly: pong' }] });
      ok(`Chat: "${r.text.trim().slice(0, 40)}" (${r.latencyMs} ms)`);
      const t = await q.chat({ model: config.llm.agentModel, messages: [ask], tools: [tool] });
      t.toolCalls.length ? ok(`Tool calling works (called ${t.toolCalls[0]!.name})`) : warn(`Answered without calling the tool: "${t.text.slice(0, 80)}"`);
    } catch (e) {
      (config.llm.apiMode === 'query' ? bad : warn)(`/query failed: ${msg(e)}`);
    }

    head('CreateAI · budget');
    const project = projectBudget();
    if (project) {
      (project.percent >= 90 ? warn : ok)(`Project budget this month: $${project.usedUsd.toFixed(2)} of $${project.limitUsd.toFixed(2)} used (${project.percent.toFixed(1)}%), resets on the 1st (Arizona time)`);
    } else {
      warn('CreateAI did not report the project budget');
    }
    const b = config.budget;
    ok(`Bot limits: ${b.dailyUsd ? `$${b.dailyUsd}/day` : 'no daily limit'} · ${b.userDailyUsd ? `$${b.userDailyUsd}/person/day` : 'no per-person limit'} · background pauses at ${b.backgroundPercent}% (DAILY_BUDGET_USD, USER_DAILY_BUDGET_USD)`);
    if (project && b.dailyUsd > 0 && b.dailyUsd * 30 > project.limitUsd) {
      warn(`$${b.dailyUsd}/day × 30 days exceeds the $${project.limitUsd} monthly project budget; consider DAILY_BUDGET_USD=${Math.max(0.5, Math.floor((project.limitUsd / 31) * 10) / 10)}`);
    }

    head('CreateAI · retrieval');
    initDb(config.storage.databasePath);
    try {
      const res = await llm.raw.embeddings.create({ model: config.llm.embeddingModel, input: ['hello world'] });
      ok(`Embeddings with ${config.llm.embeddingModel}: ${res.data[0]?.embedding.length} dimensions`);
    } catch (e) {
      bad(`Embeddings with "${config.llm.embeddingModel}" failed: ${msg(e)}`);
      for (const candidate of ['openai/te3s', 'openai/te3l', 'aws/titan2']) {
        if (candidate === config.llm.embeddingModel) continue;
        try {
          await llm.raw.embeddings.create({ model: candidate, input: ['hello'] });
          warn(`→ "${candidate}" works. Set EMBEDDING_MODEL=${candidate} in .env`);
          break;
        } catch {
          /* try next */
        }
      }
      warn('Without embeddings, search falls back to keyword (BM25) only.');
    }

    if (config.llm.rerank.enabled) {
      const r = await rerank('deploy schedule', ['We deploy every Tuesday.', 'Lunch is at noon.'], 2);
      if (r) ok(`Reranker ${config.llm.rerank.model}: top doc #${r[0]!.index} (score ${r[0]!.score.toFixed(2)})`);
      else {
        const known = models.filter((m) => /rerank/i.test(m)).map((m) => m.split('/').pop());
        warn(`Reranker "${config.llm.rerank.model}" unavailable; hybrid ranking will be used.${known.length ? ` Try RERANK_MODEL=${known.join(' or ')}` : ' Set RERANK_ENABLED=false to silence.'}`);
      }
    }
  }

  head('Slack');
  if (!config.slack.botToken || !config.slack.appToken) {
    bad('SLACK_BOT_TOKEN / SLACK_APP_TOKEN missing (the CLI chat still works without them)');
  } else {
    try {
      const res = await fetch('https://slack.com/api/auth.test', { method: 'POST', headers: { Authorization: `Bearer ${config.slack.botToken}` } });
      const json = (await res.json()) as { ok: boolean; team?: string; user?: string; error?: string };
      const scopes = res.headers.get('x-oauth-scopes') ?? '';
      if (json.ok) ok(`Bot token valid: @${json.user} in ${json.team}`);
      else bad(`Bot token rejected: ${json.error}`);
      const needed = ['app_mentions:read', 'channels:history', 'channels:read', 'chat:write', 'im:history', 'reactions:read', 'users:read', 'assistant:write', 'files:read', 'commands'];
      const missing = needed.filter((s) => !scopes.split(',').map((x) => x.trim()).includes(s));
      missing.length ? warn(`Missing scopes: ${missing.join(', ')} (re-install with slack-app-manifest.json)`) : ok('All recommended scopes granted');
    } catch (e) {
      bad(`Slack check failed: ${msg(e)}`);
    }
    if (!config.slack.appToken.startsWith('xapp-')) warn('SLACK_APP_TOKEN should start with xapp- (Socket Mode app-level token)');
  }

  head('Local');
  try {
    initDb(config.storage.databasePath);
    ok(`Database ${config.storage.databasePath}`);
  } catch (e) {
    bad(`Database: ${msg(e)}`);
  }
  const skills = listSkills();
  ok(`${skills.length} skills in ${config.storage.skillsDir}${skills.length ? `: ${skills.map((s) => s.name).join(', ')}` : ''}`);
  if (!config.security.adminUsers.length) warn('ADMIN_USERS is empty: nobody can approve DM pairing codes or run admin commands');

  head('MCP');
  await initMCP();
  const servers = mcpStatus();
  if (!servers.length) warn('No MCP servers configured (optional; see mcp.example.json)');
  for (const s of servers) (s.status === 'connected' ? ok : bad)(`${s.name} (${s.transport}): ${s.status}${s.status === 'connected' ? `, ${s.tools} tools` : `: ${s.error}`}`);
  await shutdownMCP();
  console.log();
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
