/** Regression tests for issues found in code review. */
import './setup.js';
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import type { WebClient } from '@slack/web-api';
import { z } from 'zod';
import type { Identity } from '../src/agent/prompt.js';
import { runAgent, type RunResult } from '../src/agent/runtime.js';
import { getDb } from '../src/db/index.js';
import { CreateAIClient } from '../src/llm/client.js';
import { runExtraction } from '../src/memory/extractor.js';
import { listMemories } from '../src/memory/store.js';
import { addRoutine, execute, getRoutine, setPoster } from '../src/scheduler/index.js';
import { SlackResponder } from '../src/slack/ui/responder.js';
import { defineTool, registry } from '../src/tools/registry.js';
import { FakeLLM, freshDb, installFakes } from './setup.js';

beforeEach(() => {
  freshDb();
  installFakes();
});

const identity: Identity = {
  userId: 'UR', userName: 'R', channelId: null, channelName: null, threadTs: null, teamId: null,
  isDM: true, isPrivateChannel: false, timezone: 'UTC', surface: 'cli', isAdmin: false,
};

let fired = 0;
registry.register(
  defineTool({
    name: 'r_write', description: 'a write', input: z.object({}), risk: 'write', category: 'review',
    approval: () => ({ title: 'do it', detail: '' }),
    run: async () => { fired++; return 'done'; },
  }),
);

test('Stop during a pending approval cancels it; a late Approve can never run the write', async () => {
  fired = 0;
  const controller = new AbortController();
  let sawAbort = false;
  const llm = new FakeLLM([{ toolCalls: [{ name: 'r_write', arguments: '{}' }] }, { text: 'never reached' }]);
  installFakes(llm);
  const result = await runAgent({
    input: 'go', identity, sessionId: null, llm, signal: controller.signal,
    toolFilter: (t) => t.category === 'review',
    approve: (_tool, _req, signal) =>
      new Promise<boolean>((resolve) => {
        signal.addEventListener('abort', () => { sawAbort = true; });
        setTimeout(() => controller.abort(new Error('Stopped by user')), 20); // user hits Stop…
        setTimeout(() => resolve(true), 60); // …then clicks Approve too late
      }),
  });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(result.status, 'aborted');
  assert.equal(fired, 0, 'write must not execute after abort');
  assert.ok(sawAbort, 'approval UI was told to expire the card');
});

test('private-channel conversations never create workspace-wide memories', async () => {
  installFakes(new FakeLLM([{ text: '{"operations":[{"op":"add","scope":"team","kind":"fact","content":"Layoffs are planned for June","importance":9}]}' }]));
  await runExtraction({ sessionId: 's', userId: 'UR', userName: 'R', channelId: 'CPRIV', channelName: 'leadership', isDM: false, isPrivateChannel: true, exchanges: [{ user: 'x', assistant: 'y' }] });
  assert.equal(listMemories('team', 'global').length, 0);
  assert.equal(listMemories('channel', 'CPRIV').length, 1);
});

test('a failing one-shot routine is not retried forever', async () => {
  setPoster(async () => { throw new Error('channel_not_found'); });
  const r = addRoutine({ kind: 'reminder', ownerId: 'UR', channelId: 'CGONE', threadTs: null, prompt: 'x', cron: null, runAt: Math.floor(Date.now() / 1000), timezone: 'UTC' });
  await execute(r.id);
  assert.equal(getRoutine(r.id)!.status, 'done');
  assert.match((getDb().prepare('SELECT last_result FROM routines WHERE id = ?').get(r.id) as { last_result: string }).last_result, /failed: channel_not_found/);
});

function fakeWeb(opts: { failUpdate?: boolean } = {}) {
  const calls: { method: string; args: any }[] = [];
  let n = 0;
  const web = {
    chat: {
      postMessage: async (args: any) => (calls.push({ method: 'postMessage', args }), { ok: true, ts: `1.${++n}` }),
      update: async (args: any) => {
        calls.push({ method: 'update', args });
        if (opts.failUpdate) throw new Error('message_not_found');
        return { ok: true };
      },
      delete: async (args: any) => (calls.push({ method: 'delete', args }), { ok: true }),
    },
    chatStream: () => ({
      append: async (a: any) => (calls.push({ method: 'append', args: a }), { ok: true, ts: '9.9' }),
      stop: async (a: any) => (calls.push({ method: 'stop', args: a }), { ok: true }),
    }),
  };
  return { web: web as unknown as WebClient, calls };
}

const ok = (text: string): RunResult => ({ runId: 'r', text, status: 'ok', citations: [], toolsUsed: [], memoriesUsed: 0, steps: 1, usage: { promptTokens: 0, completionTokens: 0 }, costUsd: 0, durationMs: 1 });

test('a mass mention split across stream chunks is still neutralized', async () => {
  const { web, calls } = fakeWeb();
  const r = new SlackResponder(web, { channel: 'C1', threadTs: '5.5', userId: 'U', teamId: 'T', turnId: 'x', native: true });
  await r.start();
  r.onEvent({ type: 'text', delta: 'hey <!chan' });
  await new Promise((res) => setTimeout(res, 1100));
  r.onEvent({ type: 'text', delta: 'nel> and @he' });
  await new Promise((res) => setTimeout(res, 1100));
  r.onEvent({ type: 'text', delta: 're too' });
  await r.finish(ok('hey <!channel> and @here too'));
  const streamed = calls.filter((c) => c.method === 'append').map((c) => c.args.markdown_text).join('');
  assert.ok(!streamed.includes('<!channel>'), streamed);
  assert.ok(!/(^|\s)@here\b/.test(streamed), streamed);
  assert.ok(streamed.startsWith('hey '));
});

test('if the final edit fails, the answer is posted instead of being lost', async () => {
  const { web, calls } = fakeWeb({ failUpdate: true });
  const r = new SlackResponder(web, { channel: 'D1', userId: 'U', teamId: null, turnId: 'y', native: false });
  await r.start();
  await r.finish(ok('the important answer'));
  const posts = calls.filter((c) => c.method === 'postMessage');
  assert.equal(posts.length, 2, 'placeholder + fallback post');
  assert.ok(JSON.stringify(posts[1]!.args.blocks).includes('the important answer'));
});

test('streamed tool calls survive gateways that repeat the function name in every delta', async () => {
  const client = new CreateAIClient({ apiKey: 'test', baseUrl: 'http://127.0.0.1:9' });
  const chunks = [
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'get_weather', arguments: '{"ci' } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: 'get_weather', arguments: 'ty":"Tempe"}' } }] } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 5, completion_tokens: 3 } },
  ];
  (client.raw.chat.completions as any).create = async () => (async function* () { yield* chunks; })();
  const res = await client.chat({ messages: [{ role: 'user', content: 'weather?' }], onText: () => undefined, tools: [{ name: 'get_weather', description: 'd', parameters: { type: 'object' } }] });
  assert.equal(res.toolCalls[0]!.name, 'get_weather');
  assert.equal(res.toolCalls[0]!.arguments, '{"city":"Tempe"}');
  assert.equal(res.usage.estimated, false);
});
