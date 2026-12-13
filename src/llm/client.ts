/**
 * CreateAI chat clients.
 *
 * ASU CreateAI offers two chat APIs, and a project service token works with both:
 *  - OpenAI-compatible `<base>/v1/chat/completions`: token streaming + native tool calls.
 *    This is the default transport (CreateAIClient below).
 *  - Native `<base>/query` (CreateAIQueryClient in query-client.ts): no REST streaming.
 *
 * `getLLM()` returns a router: with CREATEAI_API_MODE=auto (default) it uses /v1 and
 * switches to /query for the rest of the process if /v1 turns out to be unavailable.
 * Models are addressed as `provider/model_name`, e.g. `aws/claude5_5_sonnet`; run
 * `npm run doctor` to list the models your token can use.
 *
 * Resilience:
 *  - SDK-level retries with backoff for 429/5xx and timeouts.
 *  - If the gateway rejects streaming (or `stream_options`), we transparently fall
 *    back to a non-streamed request and remember that for the rest of the process.
 *  - Requests that may not use tools get tool turns flattened to text (see history.ts),
 *    because Bedrock-backed models reject tool history without tool definitions.
 */
import OpenAI from 'openai';
import { config, requireLLM } from '../config/index.js';
import { createLogger, errMsg } from '../logger.js';
import { BudgetExceededError, checkBudget, currentScope, noteProjectBudgetExhausted, projectBudget, recordUsage, withUsageScope, type ProjectBudget } from '../observability/usage.js';
import { flattenToolHistory, hasToolHistory } from './history.js';
import { learnRates } from './pricing.js';
import { CreateAIQueryClient, isMonthlyBudgetMessage, MONTHLY_BUDGET_MESSAGE } from './query-client.js';
import { estimateMessagesTokens, estimateTokens } from './tokens.js';
import { LLMError, type ChatRequest, type ChatResult, type LLM, type ToolCall } from './types.js';

const log = createLogger('llm');

export class CreateAIClient implements LLM {
  private client: OpenAI;
  private streamingSupported = true;
  private streamUsageSupported = true;

  constructor(opts: { apiKey?: string; baseUrl?: string; timeoutMs?: number } = {}) {
    this.client = new OpenAI({
      apiKey: opts.apiKey ?? requireLLM(),
      baseURL: `${opts.baseUrl ?? config.llm.baseUrl}/v1`,
      timeout: opts.timeoutMs ?? config.llm.timeoutMs,
      maxRetries: 3,
    });
  }

  get raw(): OpenAI {
    return this.client;
  }

  async chat(req: ChatRequest): Promise<ChatResult> {
    const model = req.model ?? config.llm.agentModel;
    const started = Date.now();
    // Stream whenever the gateway allows it, even with no one watching: only streamed
    // responses carry CreateAI's exact cost. STREAMING_ENABLED=false turns this off.
    const wantsStream = this.streamingSupported && config.features.streaming;

    // tool_choice 'none' is sent as "no tools": the gateway drops tool definitions for it anyway,
    // and tool history then has to be flattened or Bedrock rejects the request.
    const useTools = Boolean(req.tools?.length) && req.toolChoice !== 'none';
    const messages = !useTools && hasToolHistory(req.messages) ? flattenToolHistory(req.messages) : req.messages;
    const body: OpenAI.Chat.ChatCompletionCreateParams = {
      model,
      messages,
      max_tokens: req.maxTokens ?? config.llm.maxOutputTokens,
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
      ...(useTools
        ? {
            tools: req.tools!.map((t) => ({
              type: 'function' as const,
              function: { name: t.name, description: t.description, parameters: t.parameters },
            })),
            tool_choice: 'auto' as const,
          }
        : {}),
    };

    try {
      const result = wantsStream ? await this.streamChat(body, req) : await this.blockingChat(body, req);
      return { ...result, model, latencyMs: Date.now() - started };
    } catch (error) {
      if (wantsStream && isStreamRejection(error)) {
        log.warn(`Streaming rejected by gateway (${errMsg(error)}); falling back to non-streaming for this process`);
        this.streamingSupported = false;
        try {
          const result = await this.blockingChat(body, req);
          return { ...result, model, latencyMs: Date.now() - started };
        } catch (fallbackError) {
          throw toLLMError(fallbackError);
        }
      }
      throw toLLMError(error);
    }
  }

  private async blockingChat(body: OpenAI.Chat.ChatCompletionCreateParams, req: ChatRequest) {
    const completion = await this.client.chat.completions.create({ ...body, stream: false }, { signal: req.signal });
    const choice = completion.choices[0];
    const message = choice?.message;
    const text = message?.content ?? '';
    const toolCalls: ToolCall[] = (message?.tool_calls ?? [])
      .filter((tc): tc is OpenAI.Chat.ChatCompletionMessageFunctionToolCall => tc.type === 'function')
      .map((tc) => ({ id: tc.id, name: tc.function.name, arguments: tc.function.arguments || '{}' }));
    // Non-streaming fallback still feeds the UI so the user sees the answer.
    if (text && req.onText) req.onText(text);
    return {
      text,
      toolCalls,
      finishReason: choice?.finish_reason ?? null,
      usage: completion.usage
        ? { promptTokens: completion.usage.prompt_tokens, completionTokens: completion.usage.completion_tokens, estimated: false }
        : { promptTokens: estimateMessagesTokens(req.messages), completionTokens: estimateTokens(text), estimated: true },
    };
  }

  private async streamChat(body: OpenAI.Chat.ChatCompletionCreateParams, req: ChatRequest) {
    let stream;
    try {
      stream = await this.client.chat.completions.create(
        { ...body, stream: true, ...(this.streamUsageSupported ? { stream_options: { include_usage: true } } : {}) },
        { signal: req.signal },
      );
    } catch (error) {
      if (this.streamUsageSupported && /stream_options/i.test(errMsg(error))) {
        this.streamUsageSupported = false;
        stream = await this.client.chat.completions.create({ ...body, stream: true }, { signal: req.signal });
      } else {
        throw error;
      }
    }

    let text = '';
    let finishReason: string | null = null;
    let usage: ChatResult['usage'] | null = null;
    const partial = new Map<number, { id: string; name: string; arguments: string }>();

    for await (const chunk of stream) {
      if (chunk.usage) usage = readUsage(body.model, chunk.usage);
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      const delta = choice.delta;
      if (delta?.content) {
        text += delta.content;
        req.onText?.(delta.content);
      }
      for (const tc of delta?.tool_calls ?? []) {
        const index = tc.index ?? partial.size;
        const entry = partial.get(index) ?? { id: '', name: '', arguments: '' };
        if (tc.id) entry.id = tc.id;
        // OpenAI sends the name once; some gateways repeat the full name in every delta.
        if (tc.function?.name && tc.function.name !== entry.name) entry.name = entry.name && !tc.function.name.startsWith(entry.name) ? entry.name + tc.function.name : tc.function.name;
        if (tc.function?.arguments) entry.arguments += tc.function.arguments;
        partial.set(index, entry);
      }
      if (choice.finish_reason) finishReason = choice.finish_reason;
    }

    const toolCalls: ToolCall[] = [...partial.entries()]
      .sort(([a], [b]) => a - b)
      .map(([index, tc]) => ({ id: tc.id || `call_${index}_${Date.now()}`, name: tc.name, arguments: tc.arguments || '{}' }))
      .filter((tc) => tc.name);

    return {
      text,
      toolCalls,
      finishReason,
      usage: usage ?? { promptTokens: estimateMessagesTokens(req.messages), completionTokens: estimateTokens(text), estimated: true },
    };
  }

  /** Lists the models available to this token (OpenAI-compatible `/v1/models`). */
  async listModels(): Promise<string[]> {
    const ids: string[] = [];
    for await (const model of this.client.models.list()) ids.push(model.id);
    return ids.sort();
  }
}

/** Usage from a streamed /v1 response; CreateAI adds cached-token details and the call's cost. */
function readUsage(model: string, u: OpenAI.CompletionUsage): ChatResult['usage'] {
  const extra = u as OpenAI.CompletionUsage & {
    prompt_tokens_details?: { cached_tokens?: number };
    cost?: { input_token_cost?: number; output_token_cost?: number; total_token_cost?: number };
  };
  const cachedTokens = extra.prompt_tokens_details?.cached_tokens || undefined;
  const cost = extra.cost;
  if (cost) learnRates(model, { promptTokens: u.prompt_tokens, completionTokens: u.completion_tokens, inputCost: cost.input_token_cost, outputCost: cost.output_token_cost, cachedTokens });
  return {
    promptTokens: u.prompt_tokens,
    completionTokens: u.completion_tokens,
    estimated: false,
    ...(cachedTokens ? { cachedTokens } : {}),
    ...(typeof cost?.total_token_cost === 'number' ? { costUsd: cost.total_token_cost } : {}),
  };
}

function isStreamRejection(error: unknown): boolean {
  if (error instanceof OpenAI.APIError) {
    const msg = errMsg(error).toLowerCase();
    return (error.status === 400 || error.status === 422 || error.status === 501) && (msg.includes('stream') || msg.includes('not supported'));
  }
  return false;
}

function toLLMError(error: unknown): Error {
  if (error instanceof OpenAI.APIUserAbortError) return error;
  if (error instanceof OpenAI.AuthenticationError) {
    return new LLMError('CreateAI rejected the token (401). Check CREATEAI_ACCESS_TOKEN in .env.', 401, false);
  }
  if (error instanceof OpenAI.PermissionDeniedError) {
    return new LLMError(`CreateAI denied access (403): ${errMsg(error)}. Is the model enabled for your project?`, 403, false);
  }
  if (error instanceof OpenAI.NotFoundError) {
    return new LLMError(`Model or endpoint not found (404): ${errMsg(error)}. Run \`npm run doctor\` to list models.`, 404, false);
  }
  if (error instanceof OpenAI.RateLimitError) {
    if (isMonthlyBudgetMessage(errMsg(error))) {
      noteProjectBudgetExhausted();
      return new LLMError(MONTHLY_BUDGET_MESSAGE, 429, false);
    }
    return new LLMError('CreateAI rate limit reached — try again shortly.', 429, true);
  }
  if (error instanceof OpenAI.APIConnectionError) return new LLMError(`Could not reach CreateAI: ${errMsg(error)}`, undefined, true);
  if (error instanceof OpenAI.APIError) return new LLMError(`CreateAI error ${error.status ?? ''}: ${errMsg(error)}`, error.status, (error.status ?? 0) >= 500);
  return error instanceof Error ? error : new Error(String(error));
}

/** True when an error means "this API route isn't available here" rather than a bad request. */
export function isRouteUnavailable(error: unknown): boolean {
  if (error instanceof LLMError) return error.status === 404 || error.status === 405 || error.status === 501;
  return false;
}

/**
 * Picks the transport per CREATEAI_API_MODE. In `auto`, a /v1 failure that looks like a missing
 * route (404/405/501) is retried on /query; if /query answers, the router stays on /query.
 * If /query fails too, the original /v1 error is reported (e.g. a wrong model name).
 */
export class CreateAIRouter implements LLM {
  private mode: 'openai' | 'query';

  constructor(
    private readonly requested: 'auto' | 'openai' | 'query' = config.llm.apiMode,
    private readonly openai: () => LLM = getCreateAI,
    private readonly query: () => LLM = getQueryClient,
  ) {
    this.mode = requested === 'query' ? 'query' : 'openai';
  }

  get activeMode(): 'openai' | 'query' {
    return this.mode;
  }

  async chat(req: ChatRequest): Promise<ChatResult> {
    if (this.mode === 'query') return this.query().chat(req);
    try {
      return await this.openai().chat(req);
    } catch (error) {
      if (this.requested !== 'auto' || req.signal?.aborted || !isRouteUnavailable(error)) throw error;
      let result: ChatResult;
      try {
        result = await this.query().chat(req);
      } catch {
        throw error;
      }
      this.mode = 'query';
      log.warn(`OpenAI-compatible endpoint unavailable (${errMsg(error)}); using ${config.llm.queryUrl} from now on`);
      return result;
    }
  }
}

/**
 * Wraps any LLM with budget checks and spend recording. Every chat call made through
 * getLLM() goes through here, attributed to the current usage scope.
 */
export class MeteredLLM implements LLM {
  constructor(readonly inner: LLM) {}

  async chat(req: ChatRequest): Promise<ChatResult> {
    const status = checkBudget(currentScope(), 'call');
    if (!status.ok) throw new BudgetExceededError(status);
    const result = await this.inner.chat(req);
    const costUsd = recordUsage({
      model: result.model,
      promptTokens: result.usage.promptTokens,
      completionTokens: result.usage.completionTokens,
      cachedTokens: result.usage.cachedTokens,
      costUsd: result.usage.costUsd,
    });
    return { ...result, usage: { ...result.usage, costUsd } };
  }
}

let createAI: CreateAIClient | null = null;
let queryClient: CreateAIQueryClient | null = null;
let metered: { inner: LLM; wrapper: MeteredLLM } | null = null;
let router: CreateAIRouter | null = null;
let override: LLM | null = null;

/** The raw OpenAI-compatible CreateAI client (embeddings, model listing). */
export function getCreateAI(): CreateAIClient {
  if (!createAI) createAI = new CreateAIClient();
  return createAI;
}

/** The native /query client. */
export function getQueryClient(): CreateAIQueryClient {
  if (!queryClient) queryClient = new CreateAIQueryClient();
  return queryClient;
}

/**
 * Refreshes the CreateAI project's monthly budget if the last reading is older than `maxAgeSec`.
 * /query responses carry it, so this costs one tiny call to the background model (~$0.00001).
 */
export async function refreshProjectBudget(maxAgeSec = 3600): Promise<ProjectBudget | null> {
  const known = projectBudget();
  if (known && Date.now() / 1000 - known.at < maxAgeSec) return known;
  if (!config.llm.apiKey) return known;
  try {
    await withUsageScope({ purpose: 'other', userId: null, channelId: null, runId: null, exempt: true }, () =>
      new MeteredLLM(getQueryClient()).chat({ model: config.llm.fastModel, messages: [{ role: 'user', content: 'Reply with: ok' }] }),
    );
  } catch (error) {
    log.debug(`Project budget refresh failed: ${errMsg(error)}`);
  }
  return projectBudget();
}

/** The chat LLM used by the agent and background jobs (metered: budgets + spend ledger). */
export function getLLM(): LLM {
  if (!override && !router) router = new CreateAIRouter();
  const inner = override ?? router!;
  if (metered?.inner !== inner) metered = { inner, wrapper: new MeteredLLM(inner) };
  return metered.wrapper;
}

/** Swap the chat LLM (tests use a scripted fake). */
export function setLLM(llm: LLM | null): void {
  override = llm;
}
