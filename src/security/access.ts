/**
 * Access control: allowlists, admin check, DM pairing, and per-user rate limiting.
 */
import { randomInt } from 'node:crypto';
import { config } from '../config/index.js';
import { getDb, now } from '../db/index.js';

const wildcard = (list: string[]) => list.length === 0 || list.includes('*');

export function isAdmin(userId: string): boolean {
  return config.security.adminUsers.includes(userId);
}

export function isChannelAllowed(channelId: string): boolean {
  if (channelId.startsWith('D')) return true;
  return wildcard(config.security.allowedChannels) || config.security.allowedChannels.includes(channelId);
}

export function isUserListed(userId: string): boolean {
  return config.security.allowedUsers.includes(userId) || isAdmin(userId);
}

/** May this user talk to the bot at all (any surface)? */
export function isUserAllowed(userId: string): boolean {
  if (config.security.dmPolicy === 'allowlist') return isUserListed(userId) || isApproved(userId);
  return wildcard(config.security.allowedUsers) || isUserListed(userId) || isApproved(userId);
}

/** DM gate: open → everyone allowed; pairing → approved users; allowlist → listed users only. */
export function canUseDM(userId: string): boolean {
  if (isAdmin(userId) || isUserListed(userId)) return true;
  if (config.security.dmPolicy === 'open') return wildcard(config.security.allowedUsers);
  return isApproved(userId);
}

export function isApproved(userId: string): boolean {
  return Boolean(getDb().prepare('SELECT 1 FROM approved_users WHERE user_id = ?').get(userId));
}

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no look-alikes

export function createPairingCode(userId: string): string {
  const db = getDb();
  const existing = db.prepare('SELECT code FROM pairing_codes WHERE user_id = ? AND expires_at > ? AND approved = 0').get(userId, now()) as { code: string } | undefined;
  if (existing) return existing.code;
  const code = Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
  db.prepare('DELETE FROM pairing_codes WHERE user_id = ?').run(userId);
  db.prepare('INSERT INTO pairing_codes(code, user_id, expires_at) VALUES (?, ?, ?)').run(code, userId, now() + 3600);
  return code;
}

export function approvePairing(code: string, approverId: string): string | null {
  if (!isAdmin(approverId)) return null;
  const db = getDb();
  const row = db.prepare('SELECT user_id FROM pairing_codes WHERE code = ? AND expires_at > ? AND approved = 0').get(code.trim().toUpperCase(), now()) as
    | { user_id: string }
    | undefined;
  if (!row) return null;
  db.prepare('UPDATE pairing_codes SET approved = 1 WHERE code = ?').run(code.trim().toUpperCase());
  db.prepare('INSERT OR REPLACE INTO approved_users(user_id, approved_by, approved_at) VALUES (?, ?, ?)').run(row.user_id, approverId, now());
  return row.user_id;
}

/** Sliding-window rate limiter (in memory). */
const hits = new Map<string, number[]>();
export function rateLimited(userId: string): boolean {
  if (isAdmin(userId) || config.security.rateLimitPer10Min === 0) return false;
  const windowStart = Date.now() - 10 * 60_000;
  const list = (hits.get(userId) ?? []).filter((t) => t > windowStart);
  if (list.length >= config.security.rateLimitPer10Min) {
    hits.set(userId, list);
    return true;
  }
  list.push(Date.now());
  hits.set(userId, list);
  return false;
}
