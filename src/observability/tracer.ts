/**
 * Run tracing: every agent run and every LLM/tool step is recorded (tokens, latency, errors,
 * arguments), so you can answer "why did it do that?" with `/clawd trace` or the App Home tab.
 * Span shape mirrors OpenTelemetry GenAI conventions (run → llm/tool child spans).
 */
import { randomUUID } from 'node:crypto';
import { getDb, now } from '../db/index.js';
import { redactSecrets } from '../security/redact.js';
import { formatUsd, runCost } from './usage.js';

export interface RunStart {
  parentId?: string | null;
  sessionId: string | null;
  userId: string | null;
  channelId: string | null;
  trigger: string;
  model: string;
  input: string;
}

export function startRun(r: RunStart): string {
  const id = `run_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
  getDb()
    .prepare(
      `INSERT INTO runs(id, parent_id, session_id, user_id, channel_id, trigger, model, status, input, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?)`,
    )
    .run(id, r.parentId ?? null, r.sessionId, r.userId, r.channelId, r.trigger, r.model, redactSecrets(r.input).slice(0, 4000), now());
  return id;
}

export function traceEvent(runId: string, e: { kind: 'llm' | 'tool' | 'approval' | 'memory' | 'error' | 'info'; name?: string; detail?: unknown; durationMs?: number; tokens?: number; error?: string }): void {
  const detail = e.detail === undefined ? null : redactSecrets(typeof e.detail === 'string' ? e.detail : JSON.stringify(e.detail)).slice(0, 4000);
  getDb()
    .prepare('INSERT INTO run_events(run_id, kind, name, detail, duration_ms, tokens, error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(runId, e.kind, e.name ?? null, detail, e.durationMs ?? null, e.tokens ?? null, e.error ? redactSecrets(e.error).slice(0, 1000) : null, now());
}

export function endRun(
  runId: string,
  r: { status: 'ok' | 'error' | 'aborted'; output?: string; steps: number; toolCalls: number; promptTokens: number; completionTokens: number; memoriesUsed: number; error?: string },
): void {
  getDb()
    .prepare(
      `UPDATE runs SET status = ?, output = ?, steps = ?, tool_calls = ?, prompt_tokens = ?, completion_tokens = ?, memories_used = ?, error = ?, ended_at = ?, cost_usd = ? WHERE id = ?`,
    )
    .run(r.status, r.output ? redactSecrets(r.output).slice(0, 4000) : null, r.steps, r.toolCalls, r.promptTokens, r.completionTokens, r.memoriesUsed, r.error ?? null, now(), runCost(runId), runId);
}

export interface RunSummary {
  id: string;
  trigger: string;
  status: string;
  input: string | null;
  steps: number;
  toolCalls: number;
  promptTokens: number;
  completionTokens: number;
  costUsd: number | null;
  startedAt: number;
  endedAt: number | null;
}

export function recentRuns(userId: string | null, limit = 5): RunSummary[] {
  const rows = getDb()
    .prepare(
      `SELECT * FROM runs WHERE parent_id IS NULL ${userId ? 'AND user_id = ?' : ''} ORDER BY started_at DESC LIMIT ?`,
    )
    .all(...(userId ? [userId, limit] : [limit])) as Record<string, any>[];
  return rows.map((r) => ({
    id: r.id,
    trigger: r.trigger,
    status: r.status,
    input: r.input,
    steps: r.steps,
    toolCalls: r.tool_calls,
    promptTokens: r.prompt_tokens,
    completionTokens: r.completion_tokens,
    costUsd: r.cost_usd ?? null,
    startedAt: r.started_at,
    endedAt: r.ended_at,
  }));
}

/** Human-readable trace of a run (and its sub-agent runs). */
export function formatTrace(runId: string): string | null {
  const db = getDb();
  const run = db.prepare('SELECT * FROM runs WHERE id = ?').get(runId) as Record<string, any> | undefined;
  if (!run) return null;
  const events = db.prepare('SELECT * FROM run_events WHERE run_id = ? ORDER BY id').all(runId) as Record<string, any>[];
  const children = db.prepare('SELECT id FROM runs WHERE parent_id = ? ORDER BY started_at').all(runId) as { id: string }[];
  const dur = run.ended_at ? `${run.ended_at - run.started_at}s` : 'running';
  const lines = [
    `*Run* \`${run.id}\` · ${run.trigger} · ${run.status} · ${dur} · ${run.steps} steps · ${run.tool_calls} tool calls · ${run.prompt_tokens}+${run.completion_tokens} tokens${run.cost_usd != null ? ` · ${formatUsd(run.cost_usd)}` : ''}`,
  ];
  for (const e of events) {
    const icon = e.kind === 'llm' ? '🧠' : e.kind === 'tool' ? '🔧' : e.kind === 'approval' ? '✋' : e.kind === 'memory' ? '💾' : e.kind === 'error' ? '❌' : 'ℹ️';
    const timing = e.duration_ms != null ? ` (${e.duration_ms} ms)` : '';
    const tokens = e.tokens != null ? ` · ${e.tokens} tok` : '';
    const detail = e.detail ? ` — ${String(e.detail).slice(0, 160).replace(/\n/g, ' ')}` : '';
    lines.push(`${icon} ${e.name ?? e.kind}${timing}${tokens}${e.error ? ` ⚠️ ${e.error}` : ''}${detail}`);
  }
  for (const c of children) lines.push(`↳ sub-agent \`${c.id}\``);
  return lines.join('\n');
}

export function recordFeedback(runId: string, userId: string, rating: 1 | -1, comment?: string): void {
  getDb()
    .prepare(
      `INSERT INTO feedback(run_id, user_id, rating, comment, created_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(run_id, user_id) DO UPDATE SET rating = excluded.rating, comment = COALESCE(excluded.comment, feedback.comment), created_at = excluded.created_at`,
    )
    .run(runId, userId, rating, comment ?? null, now());
}

export function usageStats(sinceDays = 7): { runs: number; toolCalls: number; tokens: number; thumbsUp: number; thumbsDown: number } {
  const db = getDb();
  const since = now() - sinceDays * 86400;
  const r = db
    .prepare(`SELECT COUNT(*) runs, COALESCE(SUM(tool_calls),0) tc, COALESCE(SUM(prompt_tokens + completion_tokens),0) tok FROM runs WHERE parent_id IS NULL AND started_at >= ?`)
    .get(since) as { runs: number; tc: number; tok: number };
  const f = db.prepare(`SELECT SUM(rating = 1) up, SUM(rating = -1) down FROM feedback WHERE created_at >= ?`).get(since) as { up: number | null; down: number | null };
  return { runs: r.runs, toolCalls: r.tc, tokens: r.tok, thumbsUp: f.up ?? 0, thumbsDown: f.down ?? 0 };
}
