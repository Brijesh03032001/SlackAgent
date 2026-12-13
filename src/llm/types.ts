import type OpenAI from 'openai';

/** Chat message format used throughout the agent (OpenAI-compatible, which is what CreateAI speaks). */
export type ChatMessage = OpenAI.Chat.ChatCompletionMessageParam;

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  /** Raw JSON string produced by the model. */
  arguments: string;
}

export interface Usage {
  promptTokens: number;
  completionTokens: number;
  /** True when the gateway didn't report usage and we estimated it. */
  estimated: boolean;
  /** Prompt tokens served from CreateAI's prompt cache, when it reports any. */
  cachedTokens?: number;
  /** Exact cost in US dollars, when CreateAI reports it (streamed /v1 and /query responses). */
  costUsd?: number;
}

export interface ChatRequest {
  model?: string;
  messages: ChatMessage[];
  tools?: ToolSpec[];
  /** 'none' forces a text-only answer even when tools are present. */
  toolChoice?: 'auto' | 'none';
  maxTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
  /** Streamed text deltas. Supplying this enables streaming. */
  onText?: (delta: string) => void;
}

export interface ChatResult {
  text: string;
  toolCalls: ToolCall[];
  finishReason: string | null;
  usage: Usage;
  model: string;
  latencyMs: number;
}

/** Minimal LLM interface — the real CreateAI client and test fakes both implement it. */
export interface LLM {
  chat(req: ChatRequest): Promise<ChatResult>;
}

export class LLMError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly retryable = false,
  ) {
    super(message);
    this.name = 'LLMError';
  }
}
