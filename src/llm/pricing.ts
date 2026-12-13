/**
 * Token prices, used only when CreateAI doesn't report a call's cost (embeddings, the
 * non-streaming fallback, tests). Streamed /v1 calls, /query calls and reranks carry an
 * exact cost from the gateway, and every such call also teaches us that model's rates,
 * so estimates for other calls to the same model stay accurate.
 */
import { kvGet, kvSet } from '../db/index.js';

export interface Rates {
  /** US dollars per 1M input tokens. */
  input: number;
  /** US dollars per 1M output tokens. */
  output: number;
}

/** Measured on CreateAI in December 2026 (embeddings: list price, CreateAI doesn't report it). */
const KNOWN: Record<string, Rates> = {
  'aws/claude5_5_sonnet': { input: 2.2, output: 11 },
  'aws/claude5_5_haiku': { input: 0.1, output: 0.5 },
  'openai/te3s': { input: 0.02, output: 0 },
  'openai/te3l': { input: 0.13, output: 0 },
};
/** Unknown models are priced like the Sonnet tier, so estimates err on the high side. */
const FALLBACK: Rates = KNOWN['aws/claude5_5_sonnet']!;

const learned = new Map<string, Rates>();

function kvKey(model: string): string {
  return `price:${model}`;
}

export function ratesFor(model: string): Rates {
  const cached = learned.get(model);
  if (cached) return cached;
  try {
    const stored = kvGet(kvKey(model));
    if (stored) {
      const rates = JSON.parse(stored) as Rates;
      learned.set(model, rates);
      return rates;
    }
  } catch {
    /* no database yet */
  }
  return KNOWN[model] ?? FALLBACK;
}

export function estimateCost(model: string, promptTokens: number, completionTokens: number): number {
  const r = ratesFor(model);
  return (promptTokens * r.input + completionTokens * r.output) / 1_000_000;
}

/**
 * Learns per-token rates from a call whose cost CreateAI reported. Skipped when part of the
 * prompt was cached (cached tokens are billed differently) or the counts are too small.
 */
export function learnRates(model: string, u: { promptTokens: number; completionTokens: number; inputCost?: number; outputCost?: number; cachedTokens?: number }): void {
  if (u.cachedTokens || u.inputCost === undefined || u.promptTokens < 20) return;
  const prev = ratesFor(model);
  const input = (u.inputCost / u.promptTokens) * 1_000_000;
  const output = u.outputCost !== undefined && u.completionTokens >= 20 ? (u.outputCost / u.completionTokens) * 1_000_000 : prev.output;
  if (!Number.isFinite(input) || !Number.isFinite(output)) return;
  const next = { input: round(input), output: round(output) };
  if (next.input === prev.input && next.output === prev.output && learned.has(model)) return;
  learned.set(model, next);
  try {
    kvSet(kvKey(model), JSON.stringify(next));
  } catch {
    /* no database yet */
  }
}

function round(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

/** Tests: forget learned rates. */
export function resetLearnedRates(): void {
  learned.clear();
}
