/**
 * CreateAI native `/query` transport (the endpoint in ASU's own examples).
 *
 * Verified against the live API with a project service token:
 *  - request:  { request_source: 'override_params', query, history, model_provider, model_name,
 *                model_params: { system_prompt, temperature, tools } }
 *  - `history` takes OpenAI-style messages, including assistant `tool_calls` and `tool`
 *    results, so the agent loop works natively (no prompt-based tool emulation).
 *  - response: { response: string, metadata: { usage_metric, stop_reason }, tool_calls? }.
 *    When the model calls tools, `tool_calls` is OpenAI-shaped and `response` is just the
 *    same calls serialised, so it is not treated as answer text.
 *
 * REST `/query` doesn't stream: the answer arrives in one piece and is passed to `onText`
 * at the end. The OpenAI-compatible transport (client.ts) is preferred when available.
 */
import { config, requireLLM } from '../config/index.js';
import { createLogger, errMsg } from '../logger.js';
import { noteProjectBudget, noteProjectBudgetExhausted } from '../observability/usage.js';
import { learnRates } from './pricing.js';
import { flattenToolHistory, hasToolHistory, splitModel, textOf } from './history.js';
import { estimateMessagesTokens, estimateTokens } from './tokens.js';
import { LLMError, type ChatMessage, type ChatRequest, type ChatResult, type LLM, type ToolCall } from './types.js';

const log = createLogger('llm:query');

export const MONTHLY_BUDGET_MESSAGE =
  "The CreateAI project's monthly budget is used up. It resets on the 1st (Arizona time); a project owner can request a higher limit in CreateAI.";

/** CreateAI's wording when a project has exhausted its monthly budget (see docs.aiml.asu.edu/limits). */
export function isMonthlyBudgetMessage(message: string): boolean {
  return /monthly budget/i.test(message);
}

/** Sent as `query` when the turn to answer is a tool result rather than a user message. */
export const CONTINUE_PROMPT = 'Continue: use the tool results above to proceed.';

interface QueryResponse {
  response?: string | { response?: string; metadata?: QueryMetadata };
  metadata?: QueryMetadata;
  tool_calls?: Array<{ id?: string; type?: string; function?: { name?: string; arguments?: string | Record<string, unknown> } }>;
  message?: string;
  error_type?: string;
}

interface QueryMetadata {
  stop_reason?: string;
  usage_metric?: {
    input_token_count?: number;
    output_token_count?: number;
    input_token_cost?: number;
    output_token_cost?: number;
    total_token_cost?: number;
    input_token_details?: { cached_tokens?: number };
    cost_per_month?: number;
    cost_per_month_used?: number;
    cost_per_month_percent_used?: number;
  };
}

type HistoryEntry = { role: 'user' | 'assistant' | 'tool'; content: string | null; tool_calls?: unknown[]; tool_call_id?: string };

/** Builds the /query request body from an OpenAI-style chat request. Exported for tests. */
export function buildQueryBody(req: ChatRequest, model: string): Record<string, unknown> {
  const useTools = Boolean(req.tools?.length) && req.toolChoice !== 'none';
  const messages = !useTools && hasToolHistory(req.messages) ? flattenToolHistory(req.messages) : req.messages;

  const system = messages
    .filter((m) => m.role === 'system' || m.role === 'developer')
    .map((m) => textOf(m.content))
    .filter(Boolean)
    .join('\n\n');
  const convo = messages.filter((m) => m.role !== 'system' && m.role !== 'developer');

  const last = convo[convo.length - 1];
  const endsWithUser = last?.role === 'user';
  const query = endsWithUser ? textOf(last.content) || CONTINUE_PROMPT : CONTINUE_PROMPT;
  const history = (endsWithUser ? convo.slice(0, -1) : convo).map(toHistoryEntry).filter((e): e is HistoryEntry => e !== null);

  const { provider, name } = splitModel(model);
  return {
    request_source: 'override_params',
    query,
    ...(history.length ? { history } : {}),
    ...(provider ? { model_provider: provider } : {}),
    ...(name ? { model_name: name } : {}),
    model_params: {
      ...(system ? { system_prompt: system } : {}),
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
      ...(useTools
        ? { tools: req.tools!.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } })) }
        : {}),
    },
  };
}

function toHistoryEntry(m: ChatMessage): HistoryEntry | null {
  if (m.role === 'user') return { role: 'user', content: textOf(m.content) };
  if (m.role === 'assistant') {
    const calls = Array.isArray(m.tool_calls) && m.tool_calls.length ? m.tool_calls : undefined;
    const text = textOf(m.content);
    return { role: 'assistant', content: text || (calls ? null : ''), ...(calls ? { tool_calls: calls } : {}) };
  }
  if (m.role === 'tool') return { role: 'tool', tool_call_id: m.tool_call_id, content: textOf(m.content) };
  return null;
}

/** Parses a /query response body into the shared ChatResult shape (minus model/latency). Exported for tests. */
export function parseQueryResponse(json: QueryResponse, req: ChatRequest, model = 'defaults'): Omit<ChatResult, 'model' | 'latencyMs'> {
  const nested = json.response && typeof json.response === 'object' ? json.response : null;
  const metadata = json.metadata ?? nested?.metadata ?? {};
  const toolCalls: ToolCall[] = (json.tool_calls ?? [])
    .filter((tc) => tc?.function?.name)
    .map((tc, i) => ({
      id: tc.id || `call_${i}_${Date.now()}`,
      name: tc.function!.name!,
      arguments: typeof tc.function!.arguments === 'string' ? tc.function!.arguments || '{}' : JSON.stringify(tc.function!.arguments ?? {}),
    }));
  const raw = nested ? (nested.response ?? '') : typeof json.response === 'string' ? json.response : '';
  // With tool calls, `response` is only the calls serialised again; there is no answer text yet.
  const text = toolCalls.length ? '' : raw;
  const usage = metadata.usage_metric;
  const stop = metadata.stop_reason;
  noteProjectBudget(usage);
  const cachedTokens = usage?.input_token_details?.cached_tokens || undefined;
  if (usage && typeof usage.input_token_count === 'number') {
    learnRates(model, { promptTokens: usage.input_token_count, completionTokens: usage.output_token_count ?? 0, inputCost: usage.input_token_cost, outputCost: usage.output_token_cost, cachedTokens });
  }
  return {
    text,
    toolCalls,
    finishReason: toolCalls.length || stop === 'tool_use' ? 'tool_calls' : stop === 'max_tokens' ? 'length' : stop ? 'stop' : null,
    usage:
      usage && typeof usage.input_token_count === 'number'
        ? {
            promptTokens: usage.input_token_count,
            completionTokens: usage.output_token_count ?? 0,
            estimated: false,
            ...(cachedTokens ? { cachedTokens } : {}),
            ...(typeof usage.total_token_cost === 'number' ? { costUsd: usage.total_token_cost } : {}),
          }
        : { promptTokens: estimateMessagesTokens(req.messages), completionTokens: estimateTokens(text), estimated: true },
  };
}

const RETRYABLE = new Set([429, 502, 503, 504]);

export class CreateAIQueryClient implements LLM {
  private readonly apiKey: string;
  private readonly url: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private warnedImages = false;

  constructor(opts: { apiKey?: string; queryUrl?: string; timeoutMs?: number; fetchImpl?: typeof fetch } = {}) {
    this.apiKey = opts.apiKey ?? requireLLM();
    this.url = opts.queryUrl ?? config.llm.queryUrl;
    this.timeoutMs = opts.timeoutMs ?? config.llm.timeoutMs;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async chat(req: ChatRequest): Promise<ChatResult> {
    const model = req.model ?? config.llm.agentModel;
    const started = Date.now();
    if (!this.warnedImages && req.messages.some((m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url'))) {
      this.warnedImages = true;
      log.warn('Images are not sent over /query; only their text is used. Use CREATEAI_API_MODE=openai for image understanding.');
    }
    const body = JSON.stringify(buildQueryBody(req, model));

    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await sleep(800 * 2 ** (attempt - 1), req.signal);
      try {
        const json = await this.post(body, req.signal);
        const result = parseQueryResponse(json, req, model);
        if (result.text && req.onText) req.onText(result.text);
        return { ...result, model, latencyMs: Date.now() - started };
      } catch (error) {
        if (req.signal?.aborted) throw req.signal.reason ?? error;
        lastError = error;
        const retryable = error instanceof LLMError ? error.retryable : true;
        if (!retryable) throw error;
        log.warn(`/query attempt ${attempt + 1} failed (${errMsg(error)})`);
      }
    }
    throw lastError instanceof LLMError ? lastError : new LLMError(`Could not reach CreateAI: ${errMsg(lastError)}`, undefined, true);
  }

  private async post(body: string, signal?: AbortSignal): Promise<QueryResponse> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const response = await this.fetchImpl(this.url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
      body,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const text = await response.text();
    let json: QueryResponse | null = null;
    try {
      json = JSON.parse(text) as QueryResponse;
    } catch {
      /* non-JSON error page */
    }
    if (!response.ok) throw queryError(response.status, json?.message ?? text.slice(0, 300), json?.error_type);
    if (!json) throw new LLMError('CreateAI /query returned a non-JSON response', response.status, true);
    return json;
  }
}

function queryError(status: number, message: string, errorType?: string): LLMError {
  // Native endpoints report budget and per-minute limits as HTTP 500 with error_type "rate_limit".
  if (errorType === 'rate_limit' || status === 429) {
    if (isMonthlyBudgetMessage(message)) {
      noteProjectBudgetExhausted();
      return new LLMError(MONTHLY_BUDGET_MESSAGE, 429, false);
    }
    return new LLMError('CreateAI rate limit reached — try again shortly.', 429, true);
  }
  if (status === 401) return new LLMError('CreateAI rejected the token (401). Check CREATEAI_ACCESS_TOKEN in .env.', 401, false);
  if (status === 403) return new LLMError(`CreateAI denied access (403): ${message}. Is the model enabled for your project?`, 403, false);
  if (status === 404) return new LLMError(`CreateAI /query not found (404): ${message}. Check CREATEAI_QUERY_URL.`, 404, false);
  return new LLMError(`CreateAI error ${status}: ${message}`, status, RETRYABLE.has(status));
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
