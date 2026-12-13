/**
 * Cached Slack directory: users, channels, membership and permalinks.
 * Every lookup is cached so the agent can resolve names freely without hitting rate limits.
 */
import { WebClient } from '@slack/web-api';
import { kvGet, kvSet } from '../db/index.js';
import { createLogger, errMsg } from '../logger.js';

const log = createLogger('slack-directory');

let web: WebClient | null = null;
let userWeb: WebClient | null = null;

export function initSlackWeb(botToken: string, userToken?: string): WebClient {
  web = new WebClient(botToken, { retryConfig: { retries: 3 } });
  if (userToken) userWeb = new WebClient(userToken, { retryConfig: { retries: 2 } });
  return web;
}

export function getWeb(): WebClient | null {
  return web;
}

export function getUserWeb(): WebClient | null {
  return userWeb;
}

export function requireWeb(): WebClient {
  if (!web) throw new Error('Slack is not connected in this environment.');
  return web;
}

class TTLCache<V> {
  private map = new Map<string, { value: V; expires: number }>();
  constructor(private ttlMs: number) {}
  get(key: string): V | undefined {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    if (hit.expires < Date.now()) {
      this.map.delete(key);
      return undefined;
    }
    return hit.value;
  }
  set(key: string, value: V): void {
    this.map.set(key, { value, expires: Date.now() + this.ttlMs });
  }
}

export interface SlackUser {
  id: string;
  name: string;
  realName: string;
  displayName: string;
  tz: string | null;
  isBot: boolean;
  deleted: boolean;
}

export interface SlackChannel {
  id: string;
  name: string;
  isPrivate: boolean;
  isIm: boolean;
  isMpim: boolean;
  isMember: boolean;
  isArchived: boolean;
  topic: string;
  purpose: string;
  numMembers: number;
}

const userCache = new TTLCache<SlackUser>(60 * 60_000);
const channelCache = new TTLCache<SlackChannel>(15 * 60_000);
const membershipCache = new TTLCache<Set<string>>(10 * 60_000);
let allUsers: { at: number; users: SlackUser[] } | null = null;
let allChannels: { at: number; channels: SlackChannel[] } | null = null;

function toUser(u: Record<string, any>): SlackUser {
  return {
    id: u.id,
    name: u.name ?? u.id,
    realName: u.real_name || u.profile?.real_name || u.name || u.id,
    displayName: u.profile?.display_name || u.real_name || u.name || u.id,
    tz: u.tz ?? null,
    isBot: Boolean(u.is_bot) || u.id === 'USLACKBOT',
    deleted: Boolean(u.deleted),
  };
}

function toChannel(c: Record<string, any>): SlackChannel {
  return {
    id: c.id,
    name: c.name ?? (c.is_im ? 'direct-message' : c.id),
    isPrivate: Boolean(c.is_private) || Boolean(c.is_group) || Boolean(c.is_mpim) || Boolean(c.is_im),
    isIm: Boolean(c.is_im),
    isMpim: Boolean(c.is_mpim),
    isMember: Boolean(c.is_member),
    isArchived: Boolean(c.is_archived),
    topic: c.topic?.value ?? '',
    purpose: c.purpose?.value ?? '',
    numMembers: c.num_members ?? 0,
  };
}

export async function getUser(userId: string): Promise<SlackUser | null> {
  const cached = userCache.get(userId);
  if (cached) return cached;
  if (!web) return null;
  try {
    const res = await web.users.info({ user: userId });
    if (!res.user) return null;
    const user = toUser(res.user as Record<string, any>);
    userCache.set(userId, user);
    return user;
  } catch (error) {
    log.debug(`users.info failed for ${userId}: ${errMsg(error)}`);
    return null;
  }
}

export async function userName(userId: string): Promise<string> {
  return (await getUser(userId))?.realName ?? userId;
}

export async function listUsers(): Promise<SlackUser[]> {
  if (allUsers && Date.now() - allUsers.at < 30 * 60_000) return allUsers.users;
  if (!web) return [];
  const users: SlackUser[] = [];
  let cursor: string | undefined;
  do {
    const res = await web.users.list({ limit: 200, cursor });
    for (const m of res.members ?? []) {
      const u = toUser(m as Record<string, any>);
      userCache.set(u.id, u);
      if (!u.deleted && !u.isBot) users.push(u);
    }
    cursor = res.response_metadata?.next_cursor || undefined;
  } while (cursor && users.length < 5000);
  allUsers = { at: Date.now(), users };
  return users;
}

/** Resolve "<@U123>", "@alice", "Alice Smith", or "U123". */
export async function resolveUser(query: string): Promise<SlackUser | null> {
  const q = query.trim();
  const mention = /^<@([A-Z0-9]+)(?:\|[^>]*)?>$/.exec(q);
  if (mention) return getUser(mention[1]!);
  if (/^[UW][A-Z0-9]{6,}$/.test(q)) return getUser(q);
  const needle = q.replace(/^@/, '').toLowerCase();
  const users = await listUsers();
  return (
    users.find((u) => u.name.toLowerCase() === needle || u.displayName.toLowerCase() === needle || u.realName.toLowerCase() === needle) ??
    users.find((u) => u.realName.toLowerCase().includes(needle) || u.displayName.toLowerCase().includes(needle)) ??
    null
  );
}

export async function getChannel(channelId: string): Promise<SlackChannel | null> {
  const cached = channelCache.get(channelId);
  if (cached) return cached;
  if (!web) return null;
  try {
    const res = await web.conversations.info({ channel: channelId, include_num_members: true });
    if (!res.channel) return null;
    const ch = toChannel(res.channel as Record<string, any>);
    channelCache.set(channelId, ch);
    return ch;
  } catch (error) {
    log.debug(`conversations.info failed for ${channelId}: ${errMsg(error)}`);
    return null;
  }
}

export async function listChannels(force = false): Promise<SlackChannel[]> {
  if (!force && allChannels && Date.now() - allChannels.at < 10 * 60_000) return allChannels.channels;
  if (!web) return [];
  const channels: SlackChannel[] = [];
  let cursor: string | undefined;
  do {
    const res = await web.conversations.list({ types: 'public_channel,private_channel', exclude_archived: true, limit: 200, cursor });
    for (const c of res.channels ?? []) {
      const ch = toChannel(c as Record<string, any>);
      channelCache.set(ch.id, ch);
      channels.push(ch);
    }
    cursor = res.response_metadata?.next_cursor || undefined;
  } while (cursor && channels.length < 5000);
  allChannels = { at: Date.now(), channels };
  return channels;
}

/** Resolve "<#C123|eng>", "#eng", "eng" or "C123". */
export async function resolveChannel(query: string): Promise<SlackChannel | null> {
  const q = query.trim();
  const link = /^<#([A-Z0-9]+)(?:\|([^>]*))?>$/.exec(q);
  if (link) return getChannel(link[1]!);
  if (/^[CGD][A-Z0-9]{6,}$/.test(q)) return getChannel(q);
  const name = q.replace(/^#/, '').toLowerCase();
  const channels = await listChannels();
  return channels.find((c) => c.name.toLowerCase() === name) ?? channels.find((c) => c.name.toLowerCase().includes(name)) ?? null;
}

/** Channel ids (public + private + DMs) the user belongs to — used to filter knowledge search. */
export async function userChannelIds(userId: string): Promise<Set<string> | null> {
  const cached = membershipCache.get(userId);
  if (cached) return cached;
  if (!web) return null;
  try {
    const ids = new Set<string>();
    let cursor: string | undefined;
    do {
      const res = await web.users.conversations({ user: userId, types: 'public_channel,private_channel,mpim', exclude_archived: true, limit: 200, cursor });
      for (const c of res.channels ?? []) if (c.id) ids.add(c.id);
      cursor = res.response_metadata?.next_cursor || undefined;
    } while (cursor && ids.size < 5000);
    membershipCache.set(userId, ids);
    return ids;
  } catch (error) {
    log.warn(`users.conversations failed for ${userId}: ${errMsg(error)}`);
    return null;
  }
}

/** Workspace URL (from auth.test) so permalinks can be built without an API call per message. */
export function setTeamUrl(url: string): void {
  kvSet('slack:team_url', url.endsWith('/') ? url : `${url}/`);
}

export function permalinkFor(channelId: string, ts: string, threadTs?: string | null): string | undefined {
  const base = kvGet('slack:team_url');
  if (!base) return undefined;
  const p = `${base}archives/${channelId}/p${ts.replace('.', '')}`;
  return threadTs && threadTs !== ts ? `${p}?thread_ts=${threadTs}&cid=${channelId}` : p;
}

/** Convert Slack markup to readable text: <@U1> → @Name, <#C1|eng> → #eng, <url|label> → label (url). */
export async function humanizeSlackText(text: string, names?: Map<string, string>): Promise<string> {
  const ids = [...text.matchAll(/<@([A-Z0-9]+)(?:\|[^>]*)?>/g)].map((m) => m[1]!);
  const nameOf = new Map(names ?? []);
  for (const id of ids) if (!nameOf.has(id)) nameOf.set(id, await userName(id));
  return decodeSlack(text, nameOf);
}

export function decodeSlack(text: string, names: Map<string, string> = new Map()): string {
  return text
    .replace(/<@([A-Z0-9]+)(?:\|([^>]*))?>/g, (_m, id: string, label?: string) => `@${names.get(id) ?? label ?? id}`)
    .replace(/<#([A-Z0-9]+)\|([^>]*)>/g, (_m, _id: string, name: string) => `#${name}`)
    .replace(/<#([A-Z0-9]+)>/g, (_m, id: string) => `#${id}`)
    .replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/g, '@$1')
    .replace(/<!subteam\^[A-Z0-9]+(?:\|([^>]*))?>/g, (_m, label?: string) => label ?? '@group')
    .replace(/<(https?:\/\/[^|>]+)\|([^>]+)>/g, '$2 ($1)')
    .replace(/<(https?:\/\/[^>]+)>/g, '$1')
    .replace(/<mailto:([^|>]+)\|([^>]+)>/g, '$2')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}
