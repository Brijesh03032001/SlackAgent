/**
 * Embeddings via CreateAI's OpenAI-compatible `/v1/embeddings`.
 *
 * - Vectors are L2-normalised, so cosine similarity is a plain dot product.
 * - Every vector is cached in SQLite by content hash: re-indexing unchanged text is free.
 * - If the embedding endpoint is unavailable, `embed()` returns null and callers fall
 *   back to keyword (BM25) search — the bot keeps working, just less semantically.
 */
import { createHash } from 'node:crypto';
import { config } from '../config/index.js';
import { blobToVec, getDb, vecToBlob } from '../db/index.js';
import { createLogger, errMsg } from '../logger.js';
import { checkBudget, recordUsage } from '../observability/usage.js';
import { CircuitBreaker } from './breaker.js';
import { getCreateAI } from './client.js';

const log = createLogger('embeddings');

export interface Embedder {
  readonly model: string;
  available(): boolean;
  embed(texts: string[]): Promise<Float32Array[] | null>;
}

export function hashText(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 32);
}

export function normalize(vec: Float32Array): Float32Array {
  let norm = 0;
  for (let i = 0; i < vec.length; i++) norm += vec[i]! * vec[i]!;
  norm = Math.sqrt(norm) || 1;
  const out = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i++) out[i] = vec[i]! / norm;
  return out;
}

export function dot(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  let s = 0;
  for (let i = 0; i < n; i++) s += a[i]! * b[i]!;
  return s;
}

const MAX_INPUT_CHARS = 24_000;
const BATCH = 64;

export class CreateAIEmbedder implements Embedder {
  readonly breaker = new CircuitBreaker(2, 10 * 60_000);
  constructor(readonly model: string = config.llm.embeddingModel) {}

  available(): boolean {
    return Boolean(config.llm.apiKey) && !this.breaker.isOpen;
  }

  async embed(texts: string[]): Promise<Float32Array[] | null> {
    if (texts.length === 0) return [];
    if (!this.available()) return null;
    const db = getDb();
    const getCached = db.prepare('SELECT vector FROM embedding_cache WHERE hash = ? AND model = ?');
    const putCached = db.prepare('INSERT OR REPLACE INTO embedding_cache(hash, model, vector) VALUES (?, ?, ?)');

    const prepared = texts.map((t) => t.slice(0, MAX_INPUT_CHARS) || ' ');
    const hashes = prepared.map(hashText);
    const out: (Float32Array | null)[] = hashes.map((h) => blobToVec((getCached.get(h, this.model) as { vector: Buffer } | undefined)?.vector));
    const missing = out.flatMap((v, i) => (v ? [] : [i]));
    if (missing.length === 0) return out as Float32Array[];
    if (!checkBudget().ok) {
      log.debug('Embeddings skipped: budget reached (keyword search only)');
      return null;
    }

    try {
      for (let start = 0; start < missing.length; start += BATCH) {
        const idx = missing.slice(start, start + BATCH);
        const response = await getCreateAI().raw.embeddings.create({ model: this.model, input: idx.map((i) => prepared[i]!) });
        // CreateAI doesn't report embedding cost; it is estimated from the token count.
        recordUsage({ model: this.model, promptTokens: response.usage?.prompt_tokens ?? 0, completionTokens: 0 });
        const data = [...response.data].sort((a, b) => a.index - b.index);
        if (data.length !== idx.length) throw new Error(`expected ${idx.length} embeddings, got ${data.length}`);
        db.transaction(() => {
          data.forEach((d, j) => {
            const vec = normalize(Float32Array.from(d.embedding as number[]));
            const i = idx[j]!;
            out[i] = vec;
            putCached.run(hashes[i], this.model, vecToBlob(vec));
          });
        })();
      }
      this.breaker.success();
      return out as Float32Array[];
    } catch (error) {
      this.breaker.failure(errMsg(error));
      log.warn(`Embedding request failed (${errMsg(error)}) — using keyword search only${this.breaker.isOpen ? ' for the next 10 minutes' : ''}`);
      return null;
    }
  }

}

let shared: Embedder | null = null;

export function getEmbedder(): Embedder {
  if (!shared) shared = new CreateAIEmbedder();
  return shared;
}

/** Swap the embedder (tests use a deterministic fake). */
export function setEmbedder(embedder: Embedder): void {
  shared = embedder;
}

export async function embedOne(text: string): Promise<Float32Array | null> {
  const result = await getEmbedder().embed([text]);
  return result?.[0] ?? null;
}
