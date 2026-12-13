/** Spend ledger, budgets, CreateAI project budget, and per-message tool selection (no network). */
import './setup.js';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { z } from 'zod';
import type { Identity } from '../src/agent/prompt.js';
import { runAgent } from '../src/agent/runtime.js';
import { config } from '../src/config/index.js';
import { getDb, kvSet } from '../src/db/index.js';
import { getLLM } from '../src/llm/client.js';
import { estimateCost, learnRates, ratesFor } from '../src/llm/pricing.js';
import { CreateAIQueryClient } from '../src/llm/query-client.js';
import { LLMError } from '../src/llm/types.js';
import {
  BudgetExceededError,
  checkBudget,
  formatUsageReport,
  noteProjectBudget,
  projectBudget,
  recordUsage,
  runCost,
  setBudgetNotifier,
  spentToday,
  withUsageScope,
} from '../src/observability/usage.js';
import { addRoutine, execute, setPoster, stopScheduler } from '../src/scheduler/index.js';
import { registerBuiltinTools } from '../src/tools/builtin/index.js';
import { defineTool, type Tool } from '../src/tools/registry.js';
import { recentlyUsedTools, selectTools } from '../src/tools/select.js';
import { FakeLLM, freshDb, installFakes } from './setup.js';

registerBuiltinTools();
const saved = { ...config.budget };
beforeEach(() => {
  freshDb();
  installFakes();
  Object.assign(config.budget, { dailyUsd: 3, userDailyUsd: 1, backgroundPercent: 80 });
  setBudgetNotifier(null);
});
afterEach(() => {
  Object.assign(config.budget, saved);
  setBudgetNotifier(null);
  stopScheduler();
});

const identity = (over: Partial<Identity> = {}): Identity => ({
  userId: 'UPAT', userName: 'Pat', channelId: 'CENG', channelName: 'eng', threadTs: null, teamId: null,
  isDM: false, isPrivateChannel: false, timezone: 'UTC', surface: 'slack', isAdmin: false, ...over,
});

/** Seeds spend for today, attributed to `userId` (or nobody). */
const spend = (usd: number, userId: string | null = null, purpose: 'chat' | 'memory' = 'chat') =>
  withUsageScope({ purpose, userId, channelId: null, runId: null }, () => recordUsage({ model: 'aws/claude5_5_sonnet', promptTokens: 1000, completionTokens: 100, costUsd: usd }));

const rows = () => getDb().prepare('SELECT * FROM llm_usage ORDER BY id').all() as Array<Record<string, any>>;

test('every metered call is recorded with its scope; reported cost wins, otherwise it is estimated', async () => {
  const reported = { chat: async () => ({ text: 'hi', toolCalls: [], finishReason: 'stop', usage: { promptTokens: 400, completionTokens: 50, estimated: false, costUsd: 0.0123 }, model: 'aws/claude5_5_sonnet', latencyMs: 1 }) };
  installFakes(reported);
  await withUsageScope({ purpose: 'memory', userId: 'U1', channelId: 'C1', runId: 'run_x' }, () => getLLM().chat({ messages: [{ role: 'user', content: 'x' }] }));
  installFakes(new FakeLLM([{ text: 'estimated' }]));
  const res = await withUsageScope({ purpose: 'dream' }, () => getLLM().chat({ model: 'aws/claude5_5_haiku', messages: [{ role: 'user', content: 'x' }] }));

  const [a, b] = rows();
  assert.deepEqual([a!.purpose, a!.user_id, a!.channel_id, a!.run_id, a!.cost_usd, a!.estimated], ['memory', 'U1', 'C1', 'run_x', 0.0123, 0]);
  assert.equal(b!.purpose, 'dream');
  assert.equal(b!.estimated, 1);
  assert.equal(b!.cost_usd, estimateCost('aws/claude5_5_haiku', 100, 20));
  assert.equal(res.usage.costUsd, b!.cost_usd, 'callers see the recorded cost');
});

test('agent runs record cost per run, including sub-agents, and store it on the run', async () => {
  installFakes(new FakeLLM([{ toolCalls: [{ name: 'delegate', arguments: '{"task":"look into the deploy"}' }] }, { text: 'sub-agent findings' }, { text: 'Done.' }]));
  const r = await runAgent({ input: 'research the deploy across channels', identity: identity(), sessionId: null, toolFilter: (t) => t.name === 'delegate' });
  assert.equal(r.status, 'ok');
  const all = rows();
  assert.ok(all.length >= 3);
  assert.ok(all.some((x) => x.purpose === 'subagent'), 'sub-agent calls are tagged');
  assert.ok(all.filter((x) => x.purpose === 'chat').every((x) => x.run_id === r.runId && x.user_id === 'UPAT' && x.channel_id === 'CENG'));
  const total = all.reduce((s, x) => s + x.cost_usd, 0);
  assert.ok(Math.abs(r.costUsd - total) < 1e-12, 'RunResult.costUsd covers the sub-agent too');
  assert.ok(Math.abs(runCost(r.runId) - total) < 1e-12);
  const stored = getDb().prepare('SELECT cost_usd FROM runs WHERE id = ?').get(r.runId) as { cost_usd: number };
  assert.ok(Math.abs(stored.cost_usd - total) < 1e-12);
});

test('per-person daily budget stops new conversations before any model call; admins are exempt', async () => {
  spend(1.05, 'UPAT');
  const llm = new FakeLLM([{ text: 'should not run' }]);
  installFakes(llm);
  const r = await runAgent({ input: 'hi', identity: identity(), sessionId: null });
  assert.equal(r.status, 'error');
  assert.equal(r.errorKind, 'budget');
  assert.match(r.error!, /personal AI budget/);
  assert.equal(llm.requests.length, 0);

  spend(1.05, 'UBOSS');
  const ok = await runAgent({ input: 'hi', identity: identity({ userId: 'UBOSS', isAdmin: true }), sessionId: null });
  assert.equal(ok.status, 'ok');
});

test('background work pauses at 80% of the daily budget; people keep going until 100%', () => {
  spend(2.5); // 83% of $3
  assert.equal(checkBudget({ purpose: 'memory' }).reason, 'background');
  assert.equal(checkBudget({ purpose: 'index' }).ok, false);
  assert.equal(checkBudget({ purpose: 'chat', userId: 'UNEW' }, 'start').ok, true);

  spend(0.6); // $3.10, past 100%
  assert.equal(checkBudget({ purpose: 'chat', userId: 'UNEW' }, 'start').reason, 'daily');
  assert.equal(checkBudget({ purpose: 'chat', userId: 'UNEW' }, 'call').ok, true, 'a conversation already running may finish');
  assert.equal(checkBudget({ purpose: 'chat', userId: 'UADMIN', exempt: true }, 'start').ok, true);

  spend(0.7); // $3.80, past the 125% runaway guard
  assert.equal(checkBudget({ purpose: 'chat', userId: 'UNEW' }, 'call').reason, 'runaway');
});

test('a metered call over budget throws BudgetExceededError instead of calling the model', async () => {
  spend(2.5);
  const llm = new FakeLLM([{ text: 'nope' }]);
  installFakes(llm);
  await assert.rejects(withUsageScope({ purpose: 'memory' }, () => getLLM().chat({ messages: [{ role: 'user', content: 'x' }] })), BudgetExceededError);
  assert.equal(llm.requests.length, 0);
});

test('zero means no limit', () => {
  Object.assign(config.budget, { dailyUsd: 0, userDailyUsd: 0 });
  spend(500, 'UPAT');
  assert.equal(checkBudget({ purpose: 'chat', userId: 'UPAT' }, 'start').ok, true);
  assert.equal(checkBudget({ purpose: 'memory' }).ok, true);
});

test('CreateAI project budget: background pauses at 95%, everything stops at 100%, old months are ignored', () => {
  noteProjectBudget({ cost_per_month: 100, cost_per_month_used: 96, cost_per_month_percent_used: 96 });
  assert.equal(projectBudget()!.usedUsd, 96);
  assert.equal(checkBudget({ purpose: 'dream' }).reason, 'project');
  assert.equal(checkBudget({ purpose: 'chat', userId: 'U' }, 'start').ok, true);

  noteProjectBudget({ cost_per_month: 100, cost_per_month_used: 100, cost_per_month_percent_used: 100 });
  assert.equal(checkBudget({ purpose: 'chat', userId: 'U', exempt: true }, 'start').reason, 'project');

  kvSet('createai:project_budget', JSON.stringify({ limitUsd: 100, usedUsd: 100, percent: 100, at: Math.floor(Date.now() / 1000) - 40 * 86_400 }));
  assert.equal(projectBudget(), null, 'a reading from an earlier month no longer applies');
});

test('a used-up monthly budget on /query is not retried and pauses the bot', async () => {
  let calls = 0;
  const client = new CreateAIQueryClient({
    apiKey: 't',
    queryUrl: 'https://example.test/query',
    fetchImpl: (async () => {
      calls++;
      return new Response(JSON.stringify({ message: 'This project has exhausted its monthly budget.', error_type: 'rate_limit' }), { status: 500 });
    }) as typeof fetch,
  });
  await assert.rejects(client.chat({ messages: [{ role: 'user', content: 'x' }] }), (e: unknown) => e instanceof LLMError && e.retryable === false && /monthly budget is used up/.test(e.message));
  assert.equal(calls, 1);
  assert.equal(projectBudget()!.percent, 100);
});

test('/query responses keep the project budget and teach the model rates', async () => {
  const client = new CreateAIQueryClient({
    apiKey: 't',
    queryUrl: 'https://example.test/query',
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({
          response: 'ok',
          metadata: { usage_metric: { input_token_count: 1000, output_token_count: 100, input_token_cost: 0.0004, output_token_cost: 0.0002, total_token_cost: 0.0006, cost_per_month: 100, cost_per_month_used: 12.5, cost_per_month_percent_used: 12.5 } },
        }),
        { status: 200 },
      )) as typeof fetch,
  });
  const r = await client.chat({ model: 'aws/some_new_model', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(r.usage.costUsd, 0.0006);
  assert.equal(projectBudget()!.usedUsd, 12.5);
  assert.deepEqual(ratesFor('aws/some_new_model'), { input: 0.4, output: 2 });
});

test('learned rates are skipped when part of the prompt was cached', () => {
  learnRates('m/cached', { promptTokens: 1000, completionTokens: 100, inputCost: 0.0001, outputCost: 0.001, cachedTokens: 800 });
  assert.deepEqual(ratesFor('m/cached'), ratesFor('aws/claude5_5_sonnet'), 'falls back to the default rates');
});

test('admins are told once when background work pauses, and once when the daily budget is reached', async () => {
  const notices: string[] = [];
  setBudgetNotifier(async (t) => void notices.push(t));
  spend(2.0);
  spend(0.5); // crosses 80%
  spend(0.1);
  await new Promise((r) => setImmediate(r));
  assert.equal(notices.length, 1);
  assert.match(notices[0]!, /Background work .* is paused/);
  spend(0.5); // crosses 100%
  await new Promise((r) => setImmediate(r));
  assert.equal(notices.length, 2);
  assert.match(notices[1]!, /reached today's \$3\.00 budget/);
});

test('routines are skipped (and say so) when background work is paused', async () => {
  spend(2.6);
  const posts: string[] = [];
  setPoster(async (p) => void posts.push(p.text));
  const llm = new FakeLLM([{ text: 'digest' }]);
  installFakes(llm);
  const r = addRoutine({ kind: 'routine', ownerId: 'UPAT', channelId: 'CENG', threadTs: null, prompt: 'digest', cron: null, runAt: Math.floor(Date.now() / 1000), timezone: 'UTC' });
  await execute(r.id);
  assert.equal(llm.requests.length, 0);
  assert.match(posts[0]!, /Routine #\d+ skipped: Paused/);
});

test('usage report: people see their own use, admins see the workspace', () => {
  spend(0.4, 'UPAT');
  spend(0.2, 'UKIM', 'memory');
  const mine = formatUsageReport({ admin: false, userId: 'UPAT' });
  assert.deepEqual(mine, ['*Your AI use today:* $0.40 of your $1.00 daily budget (40%)']);
  const all = formatUsageReport({ admin: true, userId: 'UPAT' }).join('\n');
  assert.match(all, /Workspace today:\* \$0\.60 of \$3\.00 \(20%\)/);
  assert.match(all, /chat \$0\.40 \(1\) · memory \$0\.20 \(1\)/);
  assert.match(all, /<@UPAT> \$0\.40 · <@UKIM> \$0\.20/);
  assert.equal(spentToday('UKIM'), 0.2);
});

// ---------------------------------------------------------------- tool selection

const tool = (name: string, description: string, extra: { triggers?: RegExp; category?: string } = {}): Tool<any> =>
  defineTool({ name, description, input: z.object({}), risk: 'read', category: extra.category ?? 'test', deferred: true, triggers: extra.triggers, run: async () => 'ok' });

test('selectTools: triggers, last turn, and keyword ranking for tools without triggers', () => {
  const reminder = tool('set_reminder', 'Remind someone later', { triggers: /\bremind/i });
  const routine = tool('create_routine', 'Recurring scheduled agent runs', { triggers: /\bevery\b/i });
  const github = tool('github__create_issue', 'Create a GitHub issue in a repository', { category: 'mcp:github' });
  const notion = tool('notion__search', 'Search Notion pages and databases', { category: 'mcp:notion' });
  const all = [reminder, routine, github, notion];
  const names = (msg: string, used = new Set<string>()) => selectTools(all, msg, used).map((t) => t.name).sort();

  assert.deepEqual(names('remind me tomorrow to ship'), ['set_reminder']);
  assert.deepEqual(names('hi'), []);
  assert.deepEqual(names('please open a github issue for this bug'), ['github__create_issue']);
  assert.deepEqual(names('yes, do that', new Set(['create_routine'])), ['create_routine'], 'sticky from the previous turn');
});

test('recentlyUsedTools reads the internal notes of the last assistant turns', () => {
  const candidates = [tool('set_reminder', 'x'), tool('fetch_url', 'y'), tool('log_decision', 'z')];
  const history = [
    { role: 'assistant', content: 'Old.\n\n[internal notes — tools used this turn: log_decision({"title":"a"}) → ok]' },
    { role: 'user', content: 'thanks' },
    { role: 'assistant', content: 'Set.\n\n[internal notes — tools used this turn: set_reminder({"text":"x"}) → ok]' },
  ];
  assert.deepEqual([...recentlyUsedTools(history, candidates, 1)], ['set_reminder']);
  assert.deepEqual([...recentlyUsedTools(history, candidates, 2)].sort(), ['log_decision', 'set_reminder']);
});
