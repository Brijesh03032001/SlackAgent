/** Per-user and per-channel settings (incognito mode, ambient mode, catch-up bookmark). */
import { getDb, now } from '../db/index.js';

export function isIncognito(userId: string): boolean {
  const row = getDb().prepare('SELECT incognito FROM user_prefs WHERE user_id = ?').get(userId) as { incognito: number } | undefined;
  return Boolean(row?.incognito);
}

export function setIncognito(userId: string, on: boolean): void {
  getDb()
    .prepare('INSERT INTO user_prefs(user_id, incognito) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET incognito = excluded.incognito')
    .run(userId, on ? 1 : 0);
}

export function getLastCatchup(userId: string): number | null {
  const row = getDb().prepare('SELECT last_catchup_at FROM user_prefs WHERE user_id = ?').get(userId) as { last_catchup_at: number | null } | undefined;
  return row?.last_catchup_at ?? null;
}

export function setLastCatchup(userId: string): void {
  getDb()
    .prepare('INSERT INTO user_prefs(user_id, last_catchup_at) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET last_catchup_at = excluded.last_catchup_at')
    .run(userId, now());
}

export function isAmbient(channelId: string): boolean {
  const row = getDb().prepare('SELECT ambient FROM channel_settings WHERE channel_id = ?').get(channelId) as { ambient: number } | undefined;
  return Boolean(row?.ambient);
}

export function setAmbient(channelId: string, on: boolean): void {
  getDb()
    .prepare('INSERT INTO channel_settings(channel_id, ambient) VALUES (?, ?) ON CONFLICT(channel_id) DO UPDATE SET ambient = excluded.ambient')
    .run(channelId, on ? 1 : 0);
}

export function ambientChannels(): string[] {
  return (getDb().prepare('SELECT channel_id FROM channel_settings WHERE ambient = 1').all() as { channel_id: string }[]).map((r) => r.channel_id);
}
