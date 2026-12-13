/**
 * Picks which deferred tools to load up front for a message ("tool RAG").
 *
 * Tool definitions are the bulk of every model call's input (a one-word message to the full
 * toolset was ~3,000 of ~4,400 input tokens), and CreateAI has no prompt caching, so each
 * call pays for them again. Instead of sending everything, a small core is always sent and
 * deferred tools are loaded when:
 *  - the message matches the tool's `triggers` pattern (precise, for built-in tools),
 *  - the tool was used in the previous turn (follow-ups like "yes, do that"), or
 *  - keyword ranking (BM25) matches it well, for tools without triggers (e.g. MCP tools).
 * Anything missed is still reachable: the prompt names the unloaded tools, the runtime
 * accepts a call to any deferred tool by name, and `search_tools` loads them on demand.
 */
import { BM25 } from './bm25.js';
import type { Tool } from './registry.js';

type AnyTool = Tool<any>;

/** Minimum BM25 score for keyword-ranked tools (about one distinctive word in common). */
const MIN_SCORE = 2;
const MAX_RANKED = 3;

export function selectTools(deferred: AnyTool[], text: string, recentlyUsed: ReadonlySet<string> = new Set()): AnyTool[] {
  const picked = new Map<string, AnyTool>();
  for (const t of deferred) {
    if (recentlyUsed.has(t.name) || t.triggers?.test(text)) picked.set(t.name, t);
  }
  const ranked = deferred.filter((t) => !t.triggers && !picked.has(t.name));
  if (ranked.length && text.trim()) {
    const index = new BM25(ranked, (t) => `${t.name.replace(/[_-]+/g, ' ')} ${t.category} ${t.description}`);
    for (const { item, score } of index.search(text, MAX_RANKED)) if (score >= MIN_SCORE) picked.set(item.name, item);
  }
  return [...picked.values()];
}

/** Tool names mentioned in the internal notes of recent assistant turns ("tools used this turn: name(args) …"). */
export function recentlyUsedTools(history: Array<{ role: string; content?: unknown }>, candidates: AnyTool[], lookback = 2): Set<string> {
  const used = new Set<string>();
  const recent = history.filter((m) => m.role === 'assistant').slice(-lookback);
  for (const m of recent) {
    const text = typeof m.content === 'string' ? m.content : '';
    const notes = text.slice(text.lastIndexOf('[internal notes'));
    if (!notes.startsWith('[internal notes')) continue;
    for (const t of candidates) if (notes.includes(`${t.name}(`)) used.add(t.name);
  }
  return used;
}
