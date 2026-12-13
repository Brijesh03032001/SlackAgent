/**
 * Human-in-the-loop approvals: a write action pauses the agent and posts an Approve / Deny card.
 * The run resumes the moment the requester (or an admin) clicks — or is denied after a timeout.
 */
import { randomUUID } from 'node:crypto';
import type { WebClient } from '@slack/web-api';
import { config } from '../config/index.js';
import { getDb, now } from '../db/index.js';
import { createLogger, errMsg } from '../logger.js';
import { isAdmin } from '../security/access.js';
import type { ApprovalRequest } from '../tools/registry.js';
import { approvalBlocks, context, section } from './ui/blocks.js';

const log = createLogger('approvals');

interface Pending {
  resolve: (ok: boolean) => void;
  requesterId: string;
  channel: string;
  ts: string | null;
  title: string;
  timer: NodeJS.Timeout;
}

const pending = new Map<string, Pending>();

export async function requestApproval(
  web: WebClient,
  input: { runId?: string; channel: string; threadTs?: string; requesterId: string; tool: string; request: ApprovalRequest; signal?: AbortSignal },
): Promise<boolean> {
  if (input.signal?.aborted) return false;
  const id = randomUUID().replace(/-/g, '').slice(0, 16);
  const minutes = Math.round(config.security.approvalTimeoutMs / 60_000);
  getDb()
    .prepare(`INSERT INTO approvals(id, run_id, user_id, tool, summary, status, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?)`)
    .run(id, input.runId ?? null, input.requesterId, input.tool, input.request.title, now());

  let ts: string | null = null;
  try {
    const res = await web.chat.postMessage({
      channel: input.channel,
      thread_ts: input.threadTs,
      text: `Approval needed: ${input.request.title}`,
      blocks: approvalBlocks({ id, requesterId: input.requesterId, title: input.request.title, detail: input.request.detail, minutes }) as never,
    });
    ts = res.ts ?? null;
  } catch (error) {
    log.error(`Could not post approval card: ${errMsg(error)}`);
    return false;
  }

  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      void settle(web, id, false, null, 'expired');
    }, config.security.approvalTimeoutMs);
    timer.unref?.();
    pending.set(id, { resolve, requesterId: input.requesterId, channel: input.channel, ts, title: input.request.title, timer });
    // Run stopped or timed out → expire the card so nobody approves into the void.
    input.signal?.addEventListener('abort', () => void settle(web, id, false, null, 'cancelled'), { once: true });
  });
}

/** Handle a button click. Returns an error message for unauthorized clickers. */
export async function decideApproval(web: WebClient, id: string, userId: string, approve: boolean): Promise<string | null> {
  const p = pending.get(id);
  if (!p) return 'This request has already been decided or has expired.';
  if (userId !== p.requesterId && !isAdmin(userId)) return `Only <@${p.requesterId}> (or a bot admin) can decide this one.`;
  await settle(web, id, approve, userId, approve ? 'approved' : 'denied');
  return null;
}

async function settle(web: WebClient, id: string, ok: boolean, decidedBy: string | null, status: 'approved' | 'denied' | 'expired' | 'cancelled'): Promise<void> {
  const p = pending.get(id);
  if (!p) return;
  pending.delete(id);
  clearTimeout(p.timer);
  getDb().prepare('UPDATE approvals SET status = ?, decided_by = ?, decided_at = ? WHERE id = ?').run(status, decidedBy, now(), id);
  p.resolve(ok);
  if (!p.ts) return;
  const verdict =
    status === 'approved'
      ? `✅ Approved by <@${decidedBy}>`
      : status === 'denied'
        ? `🚫 Denied by <@${decidedBy}>`
        : status === 'cancelled'
          ? '⏹ Cancelled: the request was stopped or timed out, so nothing was done'
          : '⌛ Expired: nothing was done';
  await web.chat
    .update({ channel: p.channel, ts: p.ts, text: `${verdict}: ${p.title}`, blocks: [section(`*${p.title}*`), context(verdict)] as never })
    .catch((e) => log.debug(errMsg(e)));
}

/** Deny everything still pending (shutdown). */
export function denyAllPending(): void {
  for (const [id, p] of pending) {
    clearTimeout(p.timer);
    p.resolve(false);
    pending.delete(id);
  }
}
