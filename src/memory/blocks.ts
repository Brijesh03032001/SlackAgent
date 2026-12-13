/**
 * Core memory blocks (Letta/MemGPT-style): small, always-in-context documents the agent
 * edits itself with `core_memory_update`.
 *   persona  — who the bot is in this workspace + learned team conventions (team-wide)
 *   human    — a living profile of the person it's talking to (per user)
 *   channel  — purpose, norms and current focus of a channel (per channel)
 * The nightly consolidation ("dream") also rewrites `human`/`channel` from long-term memory.
 */
import { config } from '../config/index.js';
import { getDb, now } from '../db/index.js';
import { redactSecrets } from '../security/redact.js';

export type BlockLabel = 'persona' | 'human' | 'channel';

const LIMITS: Record<BlockLabel, number> = { persona: 2000, human: 1500, channel: 1500 };

export const DEFAULT_PERSONA = `I am ${config.botName}, an AI teammate in this Slack workspace.
- I am direct, warm and concise. I lead with the answer, then the detail.
- I know the team's Slack history, remember people's preferences, and use connected tools to get work done.
- I am honest about uncertainty and always cite where information came from.`;

function key(label: BlockLabel, ref: { userId?: string; channelId?: string | null }): { scope: string; scopeId: string } {
  if (label === 'persona') return { scope: 'team', scopeId: 'global' };
  if (label === 'human') {
    if (!ref.userId) throw new Error('userId required for the human block');
    return { scope: 'user', scopeId: ref.userId };
  }
  if (!ref.channelId) throw new Error('channelId required for the channel block');
  return { scope: 'channel', scopeId: ref.channelId };
}

export function getBlock(label: BlockLabel, ref: { userId?: string; channelId?: string | null }): string {
  const { scope, scopeId } = key(label, ref);
  const row = getDb().prepare('SELECT content FROM memory_blocks WHERE scope = ? AND scope_id = ? AND label = ?').get(scope, scopeId, label) as
    | { content: string }
    | undefined;
  if (row) return row.content;
  return label === 'persona' ? DEFAULT_PERSONA : '';
}

export function setBlock(label: BlockLabel, ref: { userId?: string; channelId?: string | null }, content: string, updatedBy: string): void {
  const { scope, scopeId } = key(label, ref);
  const clean = redactSecrets(content).trim().slice(0, LIMITS[label]);
  getDb()
    .prepare(
      `INSERT INTO memory_blocks(scope, scope_id, label, content, char_limit, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(scope, scope_id, label) DO UPDATE SET content = excluded.content, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    )
    .run(scope, scopeId, label, clean, LIMITS[label], updatedBy, now());
}

export type BlockEditResult = { ok: true; content: string } | { ok: false; error: string };

export function appendToBlock(label: BlockLabel, ref: { userId?: string; channelId?: string | null }, text: string, updatedBy: string): BlockEditResult {
  const current = getBlock(label, ref);
  const addition = text.trim();
  if (!addition) return { ok: false, error: 'Nothing to append.' };
  if (current.toLowerCase().includes(addition.toLowerCase())) return { ok: true, content: current };
  const next = current ? `${current}\n- ${addition.replace(/^-\s*/, '')}` : `- ${addition.replace(/^-\s*/, '')}`;
  if (next.length > LIMITS[label]) {
    return { ok: false, error: `The ${label} block is full (${current.length}/${LIMITS[label]} chars). Use operation "replace" to condense it first.` };
  }
  setBlock(label, ref, next, updatedBy);
  return { ok: true, content: next };
}

export function replaceInBlock(label: BlockLabel, ref: { userId?: string; channelId?: string | null }, oldText: string, newText: string, updatedBy: string): BlockEditResult {
  const current = getBlock(label, ref);
  if (!oldText) {
    // full rewrite
    if (newText.length > LIMITS[label]) return { ok: false, error: `New content exceeds the ${LIMITS[label]} char limit.` };
    setBlock(label, ref, newText, updatedBy);
    return { ok: true, content: newText };
  }
  if (!current.includes(oldText)) return { ok: false, error: 'old_text not found in the block — copy it exactly.' };
  const next = current.replace(oldText, newText);
  if (next.length > LIMITS[label]) return { ok: false, error: `Result exceeds the ${LIMITS[label]} char limit.` };
  setBlock(label, ref, next, updatedBy);
  return { ok: true, content: next };
}

export function clearUserBlock(userId: string): void {
  getDb().prepare(`DELETE FROM memory_blocks WHERE scope = 'user' AND scope_id = ?`).run(userId);
}
