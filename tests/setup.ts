/** Test harness: import this FIRST in every test file. */
import './env.js';
import { openDatabase, setDb } from '../src/db/index.js';
import { hashText, normalize, setEmbedder, type Embedder } from '../src/llm/embeddings.js';
import { setLLM } from '../src/llm/client.js';
import { resetLearnedRates } from '../src/llm/pricing.js';
import type { ChatRequest, ChatResult, LLM, ToolCall } from '../src/llm/types.js';
import { tokenize } from '../src/tools/bm25.js';

export function freshDb(): void {
  setDb(openDatabase(':memory:'));
  resetLearnedRates();
}

/** Deterministic bag-of-words embedder: texts sharing words get similar vectors. */
export class FakeEmbedder implements Embedder {
  readonly model = 'fake-embed';
  calls = 0;
  available(): boolean {
    return true;
  }
  async embed(texts: string[]): Promise<Float32Array[]> {
    this.calls++;
    return texts.map((t) => {
      const v = new Float32Array(256);
      for (const tok of tokenize(t)) v[Number.parseInt(hashText(tok).slice(0, 6), 16) % 256]! += 1;
      return normalize(v);
    });
  }
}

export type ScriptStep = { text?: string; toolCalls?: Omit<ToolCall, 'id'>[] } | ((req: ChatRequest) => { text?: string; toolCalls?: Omit<ToolCall, 'id'>[] });

/** Scripted LLM: returns the next step each call and records requests. */
export class FakeLLM implements LLM {
  requests: ChatRequest[] = [];
  private i = 0;
  constructor(
    private script: ScriptStep[],
    private fallback: ScriptStep = { text: '{"operations":[]}' },
  ) {}
  async chat(req: ChatRequest): Promise<ChatResult> {
    this.requests.push(structuredClone({ ...req, signal: undefined, onText: undefined }));
    const raw = this.script[this.i++] ?? this.fallback;
    const step = typeof raw === 'function' ? raw(req) : raw;
    if (step.text) req.onText?.(step.text);
    return {
      text: step.text ?? '',
      toolCalls: (step.toolCalls ?? []).map((c, n) => ({ ...c, id: `call_${this.i}_${n}` })),
      finishReason: step.toolCalls?.length ? 'tool_calls' : 'stop',
      usage: { promptTokens: 100, completionTokens: 20, estimated: false },
      model: req.model ?? 'fake',
      latencyMs: 1,
    };
  }
}

export function installFakes(llm?: LLM): FakeEmbedder {
  const embedder = new FakeEmbedder();
  setEmbedder(embedder);
  setLLM(llm ?? new FakeLLM([]));
  return embedder;
}
