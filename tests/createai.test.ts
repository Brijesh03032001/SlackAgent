/** CreateAI transports: /query client, endpoint router, and tool-history flattening (no network). */
import './setup.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CreateAIClient, CreateAIRouter } from '../src/llm/client.js';
import { flattenToolHistory, hasToolHistory, splitModel } from '../src/llm/history.js';
import { buildQueryBody, CONTINUE_PROMPT, CreateAIQueryClient, parseQueryResponse } from '../src/llm/query-client.js';
import { LLMError, type ChatMessage, type ChatRequest, type ChatResult, type LLM, type ToolSpec } from '../src/llm/types.js';

const tool: ToolSpec = { name: 'get_time', description: 'time in a city', parameters: { type: 'object', properties: { city: { type: 'string' } } } };
const call = { id: 'tooluse_1', type: 'function' as const, function: { name: 'get_time', arguments: '{"city":"Phoenix"}' } };
const toolTurns: ChatMessage[] = [
  { role: 'system', content: 'Be terse.' },
  { role: 'user', content: 'Time in Phoenix?' },
  { role: 'assistant', content: 'Checking.', tool_calls: [call] },
  { role: 'tool', tool_call_id: 'tooluse_1', content: '{"time":"3:14 PM"}' },
  { role: 'user', content: '[system] Step limit reached. Answer now.' },
];

test('flattenToolHistory turns tool turns into alternating plain text without mutating the input', () => {
  const before = JSON.stringify(toolTurns);
  const flat = flattenToolHistory(toolTurns);
  assert.equal(JSON.stringify(toolTurns), before, 'input untouched');
  assert.equal(hasToolHistory(flat), false);
  assert.deepEqual(flat.map((m) => m.role), ['system', 'user', 'assistant', 'user']);
  assert.match(String(flat[2]!.content), /Checking\.\n\[called tool get_time\(\{"city":"Phoenix"\}\)\]/);
  // Tool result and the following user turn merge into one user message.
  assert.match(String(flat[3]!.content), /\[result of get_time\]\n\{"time":"3:14 PM"\}\n\n\[system\] Step limit/);
});

test('flattenToolHistory keeps image turns and never merges into the caller array', () => {
  const image: ChatMessage = { role: 'user', content: [{ type: 'text', text: 'what is this?' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } }] };
  const msgs: ChatMessage[] = [image, { role: 'assistant', content: null, tool_calls: [call] }, { role: 'tool', tool_call_id: 'tooluse_1', content: 'x' }];
  const flat = flattenToolHistory(msgs);
  assert.equal((image.content as unknown[]).length, 2, 'original parts untouched');
  assert.equal(Array.isArray(flat[0]!.content), true);
  assert.deepEqual(flat.map((m) => m.role), ['user', 'assistant', 'user']);
});

test('splitModel handles provider/model, bare names and project defaults', () => {
  assert.deepEqual(splitModel('aws/claude5_5_sonnet'), { provider: 'aws', name: 'claude5_5_sonnet' });
  assert.deepEqual(splitModel('gcp-deepmind/geminipro3_1'), { provider: 'gcp-deepmind', name: 'geminipro3_1' });
  assert.deepEqual(splitModel('claude5_5_sonnet'), { name: 'claude5_5_sonnet' });
  assert.deepEqual(splitModel('defaults'), {});
});

test('buildQueryBody: last user turn becomes query, system becomes system_prompt, tools pass through', () => {
  const body = buildQueryBody({ messages: [{ role: 'system', content: 'S' }, { role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }, { role: 'user', content: 'time?' }], tools: [tool], temperature: 0.2 }, 'aws/claude5_5_sonnet') as any;
  assert.equal(body.request_source, 'override_params');
  assert.equal(body.query, 'time?');
  assert.deepEqual(body.history, [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }]);
  assert.equal(body.model_provider, 'aws');
  assert.equal(body.model_name, 'claude5_5_sonnet');
  assert.equal(body.model_params.system_prompt, 'S');
  assert.equal(body.model_params.temperature, 0.2);
  assert.equal(body.model_params.tools[0].function.name, 'get_time');
});

test('buildQueryBody: a turn ending in a tool result keeps native tool history and asks to continue', () => {
  const body = buildQueryBody({ messages: toolTurns.slice(0, 4), tools: [tool] }, 'aws/claude5_5_sonnet') as any;
  assert.equal(body.query, CONTINUE_PROMPT);
  assert.deepEqual(body.history.map((h: any) => h.role), ['user', 'assistant', 'tool']);
  assert.equal(body.history[1].tool_calls[0].id, 'tooluse_1');
  assert.equal(body.history[2].tool_call_id, 'tooluse_1');
});

test("buildQueryBody: toolChoice 'none' sends no tools and flattens tool history (Bedrock rule)", () => {
  const body = buildQueryBody({ messages: toolTurns, tools: [tool], toolChoice: 'none' }, 'defaults') as any;
  assert.equal(body.model_params.tools, undefined);
  assert.equal(body.model_provider, undefined);
  assert.ok(body.history.every((h: any) => h.role !== 'tool' && !h.tool_calls));
  assert.match(body.query, /\[result of get_time\][\s\S]*Step limit/);
});

test('parseQueryResponse: tool calls, plain answers and the nested response shape', () => {
  const req: ChatRequest = { messages: [{ role: 'user', content: 'x' }] };
  const withTools = parseQueryResponse(
    { response: '[{"id":"t1"}]', tool_calls: [{ id: 't1', type: 'function', function: { name: 'get_time', arguments: '{"city":"Tempe"}' } }], metadata: { stop_reason: 'tool_use', usage_metric: { input_token_count: 40, output_token_count: 9 } } },
    req,
  );
  assert.equal(withTools.text, '', 'serialised calls are not answer text');
  assert.equal(withTools.finishReason, 'tool_calls');
  assert.deepEqual(withTools.toolCalls, [{ id: 't1', name: 'get_time', arguments: '{"city":"Tempe"}' }]);
  assert.deepEqual(withTools.usage, { promptTokens: 40, completionTokens: 9, estimated: false });

  const plain = parseQueryResponse({ response: 'pong', metadata: { stop_reason: 'end_turn' } }, req);
  assert.equal(plain.text, 'pong');
  assert.equal(plain.finishReason, 'stop');
  assert.equal(plain.usage.estimated, true);

  const nested = parseQueryResponse({ response: { response: 'nested pong', metadata: { stop_reason: 'max_tokens' } } }, req);
  assert.equal(nested.text, 'nested pong');
  assert.equal(nested.finishReason, 'length');

  const objectArgs = parseQueryResponse({ response: '', tool_calls: [{ function: { name: 'get_time', arguments: { city: 'Mesa' } } }] }, req);
  assert.equal(objectArgs.toolCalls[0]!.arguments, '{"city":"Mesa"}');
});

function fakeFetch(responses: Array<{ status: number; body: unknown }>, seen: Array<{ url: string; init: RequestInit }>): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), init: init ?? {} });
    const next = responses.shift() ?? { status: 500, body: { message: 'no more responses' } };
    return new Response(typeof next.body === 'string' ? next.body : JSON.stringify(next.body), { status: next.status });
  }) as typeof fetch;
}

test('CreateAIQueryClient posts to the query URL with the bearer token and streams the answer once', async () => {
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const client = new CreateAIQueryClient({ apiKey: 'tok', queryUrl: 'https://example.test/query', fetchImpl: fakeFetch([{ status: 200, body: { response: 'pong', metadata: { stop_reason: 'end_turn' } } }], seen) });
  const deltas: string[] = [];
  const res = await client.chat({ model: 'aws/claude5_5_haiku', messages: [{ role: 'user', content: 'ping' }], onText: (d) => deltas.push(d) });
  assert.equal(res.text, 'pong');
  assert.deepEqual(deltas, ['pong']);
  assert.equal(seen[0]!.url, 'https://example.test/query');
  assert.equal((seen[0]!.init.headers as Record<string, string>).Authorization, 'Bearer tok');
  assert.equal(JSON.parse(String(seen[0]!.init.body)).model_name, 'claude5_5_haiku');
});

test('CreateAIQueryClient retries 503 but not 401', async () => {
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const flaky = new CreateAIQueryClient({ apiKey: 't', queryUrl: 'https://example.test/query', fetchImpl: fakeFetch([{ status: 503, body: { message: 'busy' } }, { status: 200, body: { response: 'ok' } }], seen) });
  assert.equal((await flaky.chat({ messages: [{ role: 'user', content: 'x' }] })).text, 'ok');
  assert.equal(seen.length, 2);

  const denied: Array<{ url: string; init: RequestInit }> = [];
  const bad = new CreateAIQueryClient({ apiKey: 't', queryUrl: 'https://example.test/query', fetchImpl: fakeFetch([{ status: 401, body: { message: 'nope' } }], denied) });
  await assert.rejects(bad.chat({ messages: [{ role: 'user', content: 'x' }] }), (e: unknown) => e instanceof LLMError && e.status === 401 && /CREATEAI_ACCESS_TOKEN/.test(e.message));
  assert.equal(denied.length, 1, 'auth errors are not retried');
});

test("CreateAIClient: toolChoice 'none' after tool turns sends no tools and no tool messages", async () => {
  const client = new CreateAIClient({ apiKey: 'test', baseUrl: 'http://127.0.0.1:9' });
  let body: any;
  (client.raw.chat.completions as any).create = async (b: unknown) => {
    body = b;
    return (async function* () {
      yield { choices: [{ index: 0, delta: { content: 'It is 3:14 PM.' } }] };
      yield { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } };
    })();
  };
  const res = await client.chat({ messages: toolTurns, tools: [tool], toolChoice: 'none' });
  assert.equal(res.text, 'It is 3:14 PM.');
  assert.equal(body.tools, undefined);
  assert.equal(body.tool_choice, undefined);
  assert.ok(body.messages.every((m: ChatMessage) => m.role !== 'tool' && !(m.role === 'assistant' && m.tool_calls)));

  // With tools allowed, history goes through untouched.
  await client.chat({ messages: toolTurns.slice(0, 4), tools: [tool] });
  assert.equal(body.tool_choice, 'auto');
  assert.equal(body.messages[3].role, 'tool');
});

class StubLLM implements LLM {
  calls = 0;
  constructor(private readonly behaviour: () => Promise<ChatResult>) {}
  chat(): Promise<ChatResult> {
    this.calls++;
    return this.behaviour();
  }
}
const okResult = (text: string): ChatResult => ({ text, toolCalls: [], finishReason: 'stop', usage: { promptTokens: 1, completionTokens: 1, estimated: false }, model: 'm', latencyMs: 1 });
const req: ChatRequest = { messages: [{ role: 'user', content: 'x' }] };

test('CreateAIRouter (auto) moves to /query when /v1 is missing, and stays there', async () => {
  const v1 = new StubLLM(() => Promise.reject(new LLMError('not found', 404)));
  const query = new StubLLM(() => Promise.resolve(okResult('from query')));
  const router = new CreateAIRouter('auto', () => v1, () => query);
  assert.equal((await router.chat(req)).text, 'from query');
  assert.equal(router.activeMode, 'query');
  await router.chat(req);
  assert.equal(v1.calls, 1, '/v1 not retried once /query is chosen');
  assert.equal(query.calls, 2);
});

test('CreateAIRouter does not fall back on auth errors, in openai mode, or when /query also fails', async () => {
  const query = new StubLLM(() => Promise.resolve(okResult('q')));
  const auth = new CreateAIRouter('auto', () => new StubLLM(() => Promise.reject(new LLMError('bad token', 401))), () => query);
  await assert.rejects(auth.chat(req), /bad token/);
  const pinned = new CreateAIRouter('openai', () => new StubLLM(() => Promise.reject(new LLMError('missing', 404))), () => query);
  await assert.rejects(pinned.chat(req), /missing/);
  assert.equal(query.calls, 0);

  const bothDown = new CreateAIRouter(
    'auto',
    () => new StubLLM(() => Promise.reject(new LLMError('model aws/nope not found', 404))),
    () => new StubLLM(() => Promise.reject(new LLMError('query failed too', 500))),
  );
  await assert.rejects(bothDown.chat(req), /model aws\/nope not found/, 'original /v1 error is reported');
  assert.equal(bothDown.activeMode, 'openai');

  const queryMode = new CreateAIRouter('query', () => new StubLLM(() => Promise.reject(new Error('should not call /v1'))), () => query);
  assert.equal((await queryMode.chat(req)).text, 'q');
});
