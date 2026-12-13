import './setup.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { WebClient } from '@slack/web-api';
import type { RunResult } from '../src/agent/runtime.js';
import { SlackResponder } from '../src/slack/ui/responder.js';

type Call = { method: string; args: Record<string, any> };

function fakeWeb(opts: { nativeFails?: boolean } = {}) {
  const calls: Call[] = [];
  let n = 0;
  const web = {
    chat: {
      postMessage: async (args: any) => (calls.push({ method: 'postMessage', args }), { ok: true, ts: `100.${++n}` }),
      update: async (args: any) => (calls.push({ method: 'update', args }), { ok: true }),
      delete: async (args: any) => (calls.push({ method: 'delete', args }), { ok: true }),
    },
    chatStream: (args: any) => {
      calls.push({ method: 'chatStream', args });
      return {
        append: async (a: any) => {
          if (opts.nativeFails) throw new Error('not_allowed');
          calls.push({ method: 'append', args: a });
          return null;
        },
        stop: async (a: any) => (calls.push({ method: 'stop', args: a }), { ok: true }),
      };
    },
  };
  return { web: web as unknown as WebClient, calls };
}

const result = (over: Partial<RunResult> = {}): RunResult => ({
  runId: 'run_1',
  costUsd: 0,
  text: 'Final **answer** with <!channel>',
  status: 'ok',
  citations: [{ title: '#eng', url: 'https://x.slack.com/archives/C1/p1', source: 'slack' }],
  toolsUsed: ['search_workspace'],
  memoriesUsed: 2,
  steps: 2,
  usage: { promptTokens: 1, completionTokens: 1 },
  durationMs: 1234,
  ...over,
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('update mode: placeholder → live edits → final blocks with sources, footer and feedback', async () => {
  const { web, calls } = fakeWeb();
  const r = new SlackResponder(web, { channel: 'C1', threadTs: undefined, userId: 'U1', teamId: 'T1', turnId: 't1', native: true });
  await r.start();
  assert.equal(calls[0]!.method, 'postMessage', 'top-level replies cannot stream natively');
  r.onEvent({ type: 'tool_start', id: 'a', name: 'search_workspace', label: 'Searching Slack history', args: {} });
  r.onEvent({ type: 'text', delta: 'Partial' });
  await wait(1100);
  const live = calls.find((c) => c.method === 'update');
  assert.ok(live, 'live edit happened');
  assert.ok(JSON.stringify(live!.args.blocks).includes('Searching Slack history'));
  assert.ok(JSON.stringify(live!.args.blocks).includes('stop_run'));
  await r.finish(result());
  const final = calls.filter((c) => c.method === 'update').pop()!;
  const blocks = JSON.stringify(final.args.blocks);
  assert.ok(blocks.includes('Final **answer**'));
  assert.ok(!blocks.includes('<!channel>'), 'mass mentions sanitized');
  assert.ok(blocks.includes('fb_up') && blocks.includes('show_trace'));
  assert.ok(blocks.includes('🧠 2 memories'));
  assert.ok(!blocks.includes('stop_run'), 'stop button removed at the end');
});

test('native mode: streams with chatStream and attaches blocks on stop', async () => {
  const { web, calls } = fakeWeb();
  const r = new SlackResponder(web, { channel: 'C1', threadTs: '99.1', userId: 'U1', teamId: 'T1', turnId: 't2', native: true });
  await r.start();
  r.onEvent({ type: 'text', delta: 'Hello ' });
  await wait(1100);
  r.onEvent({ type: 'text', delta: 'world' });
  await r.finish(result({ text: 'Hello world' }));
  const stream = calls.find((c) => c.method === 'chatStream')!;
  assert.equal(stream.args.thread_ts, '99.1');
  assert.equal(stream.args.recipient_user_id, 'U1');
  const appended = calls.filter((c) => c.method === 'append').map((c) => c.args.markdown_text).join('');
  assert.equal(appended, 'Hello world');
  const stop = calls.find((c) => c.method === 'stop')!;
  assert.ok(JSON.stringify(stop.args.blocks).includes('fb_down'));
  assert.ok(!calls.some((c) => c.method === 'update'), 'no edits needed');
});

test('native failure falls back to message edits without losing text', async () => {
  const { web, calls } = fakeWeb({ nativeFails: true });
  const r = new SlackResponder(web, { channel: 'C1', threadTs: '99.1', userId: 'U1', teamId: 'T1', turnId: 't3', native: true });
  await r.start();
  r.onEvent({ type: 'text', delta: 'Some streamed text' });
  await wait(1100);
  await r.finish(result({ text: 'Some streamed text, finished.' }));
  const placeholder = calls.find((c) => c.method === 'postMessage')!;
  assert.ok(JSON.stringify(placeholder.args.blocks).includes('Some streamed text'));
  const final = calls.filter((c) => c.method === 'update').pop()!;
  assert.ok(JSON.stringify(final.args.blocks).includes('finished.'));
});

test('errors are shown to the user', async () => {
  const { web, calls } = fakeWeb();
  const r = new SlackResponder(web, { channel: 'D1', userId: 'U1', teamId: null, turnId: 't4', native: false });
  await r.start();
  await r.finish(result({ status: 'error', text: '', error: 'CreateAI rate limit reached' }));
  const final = calls.filter((c) => c.method === 'update').pop()!;
  assert.ok(JSON.stringify(final.args.blocks).includes('rate limit'));
});
