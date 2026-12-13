/**
 * In-memory vector index for knowledge chunks (loaded lazily from SQLite, kept in sync on writes).
 * Brute-force dot products over normalised Float32Arrays are fast enough for tens of thousands of
 * chunks; swap in sqlite-vec / an ANN index if a workspace outgrows that.
 */
import { blobToVec, getDb } from '../db/index.js';
import { dot } from '../llm/embeddings.js';

class VectorCache {
  private vectors = new Map<string, Float32Array>();
  private loaded = false;

  private ensure(): void {
    if (this.loaded) return;
    const rows = getDb().prepare('SELECT id, embedding FROM kb_chunks WHERE embedding IS NOT NULL').all() as { id: string; embedding: Buffer }[];
    for (const r of rows) {
      const v = blobToVec(r.embedding);
      if (v) this.vectors.set(r.id, v);
    }
    this.loaded = true;
  }

  upsert(id: string, vec: Float32Array): void {
    if (this.loaded) this.vectors.set(id, vec);
  }

  remove(id: string): void {
    this.vectors.delete(id);
  }

  reset(): void {
    this.vectors.clear();
    this.loaded = false;
  }

  /** Top-k ids by cosine similarity, optionally restricted to an allow-set. */
  search(query: Float32Array, k: number, allow?: (id: string) => boolean): { id: string; score: number }[] {
    this.ensure();
    const out: { id: string; score: number }[] = [];
    for (const [id, v] of this.vectors) {
      if (v.length !== query.length) continue;
      if (allow && !allow(id)) continue;
      out.push({ id, score: dot(query, v) });
    }
    out.sort((a, b) => b.score - a.score);
    return out.slice(0, k);
  }

  get size(): number {
    this.ensure();
    return this.vectors.size;
  }
}

export const vectorCache = new VectorCache();
