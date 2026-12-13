/**
 * Scheduler: routines, reminders and system jobs.
 *
 *  - Routine  = a scheduled *agent run*: "every weekday at 9am, summarize what changed in #eng and
 *               post it to #leads". Runs read-only with the creator's permissions; output is posted.
 *  - Reminder = a scheduled message to a person or channel (no LLM call).
 *  - System   = memory consolidation ("dream"), knowledge backfill, housekeeping.
 */
import cron from 'node-cron';
import { runAgent } from '../agent/runtime.js';
import { cleanupSessions } from '../agent/session.js';
import { config } from '../config/index.js';
import { getDb, now } from '../db/index.js';
import { createLogger, errMsg } from '../logger.js';
import { checkBudget } from '../observability/usage.js';
import { dream } from '../memory/consolidator.js';
import { isAdmin } from '../security/access.js';
import { getUser } from '../slack/directory.js';

const log = createLogger('scheduler');

export interface Routine {
  id: number;
  kind: 'routine' | 'reminder';
  ownerId: string;
  channelId: string;
  threadTs: string | null;
  prompt: string;
  cron: string | null;
  runAt: number | null;
  timezone: string;
  status: 'active' | 'paused' | 'done' | 'cancelled';
  lastRunAt: number | null;
  runCount: number;
}

export type Poster = (msg: { channel: string; threadTs?: string | null; text: string; blocks?: unknown[] }) => Promise<void>;

let poster: Poster | null = null;
const cronTasks = new Map<number, cron.ScheduledTask>();
const systemTasks: cron.ScheduledTask[] = [];
const running = new Set<number>();
let ticker: NodeJS.Timeout | null = null;

export function setPoster(p: Poster): void {
  poster = p;
}

function fromRow(r: Record<string, any>): Routine {
  return {
    id: r.id,
    kind: r.kind,
    ownerId: r.owner_id,
    channelId: r.channel_id,
    threadTs: r.thread_ts,
    prompt: r.prompt,
    cron: r.cron,
    runAt: r.run_at,
    timezone: r.timezone,
    status: r.status,
    lastRunAt: r.last_run_at,
    runCount: r.run_count,
  };
}

export function validateCron(expr: string): boolean {
  return expr.trim().split(/\s+/).length === 5 && cron.validate(expr);
}

export function addRoutine(input: Omit<Routine, 'id' | 'status' | 'lastRunAt' | 'runCount'>): Routine {
  if (!input.cron && !input.runAt) throw new Error('A routine needs a cron schedule or a run time');
  if (input.cron && !validateCron(input.cron)) throw new Error(`Invalid cron expression: ${input.cron}`);
  if (input.runAt && input.runAt < now() - 60) throw new Error('That time is in the past');
  const id = Number(
    getDb()
      .prepare(
        `INSERT INTO routines(kind, owner_id, channel_id, thread_ts, prompt, cron, run_at, timezone, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(input.kind, input.ownerId, input.channelId, input.threadTs, input.prompt, input.cron, input.runAt, input.timezone, now()).lastInsertRowid,
  );
  const routine = getRoutine(id)!;
  scheduleCron(routine);
  return routine;
}

export function getRoutine(id: number): Routine | null {
  const row = getDb().prepare('SELECT * FROM routines WHERE id = ?').get(id) as Record<string, any> | undefined;
  return row ? fromRow(row) : null;
}

export function listRoutines(opts: { ownerId?: string; channelId?: string; includeInactive?: boolean } = {}): Routine[] {
  const where = [opts.includeInactive ? '1=1' : `status IN ('active','paused')`];
  const params: string[] = [];
  if (opts.ownerId) {
    where.push('owner_id = ?');
    params.push(opts.ownerId);
  }
  if (opts.channelId) {
    where.push('channel_id = ?');
    params.push(opts.channelId);
  }
  return (getDb().prepare(`SELECT * FROM routines WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT 50`).all(...params) as Record<string, any>[]).map(fromRow);
}

export function setRoutineStatus(id: number, status: Routine['status'], actorId: string): boolean {
  const r = getRoutine(id);
  if (!r || (r.ownerId !== actorId && !isAdmin(actorId))) return false;
  getDb().prepare('UPDATE routines SET status = ? WHERE id = ?').run(status, id);
  cronTasks.get(id)?.stop();
  cronTasks.delete(id);
  if (status === 'active') scheduleCron({ ...r, status });
  return true;
}

function scheduleCron(r: Routine): void {
  if (!r.cron || r.status !== 'active') return;
  cronTasks.get(r.id)?.stop();
  try {
    const task = cron.schedule(r.cron, () => void execute(r.id), { timezone: r.timezone });
    cronTasks.set(r.id, task);
  } catch (error) {
    log.warn(`Could not schedule routine #${r.id}: ${errMsg(error)}`);
  }
}

export async function execute(id: number): Promise<string | null> {
  const r = getRoutine(id);
  if (!r || r.status !== 'active' || running.has(id)) return null;
  running.add(id);
  try {
    let text: string;
    const budget = r.kind === 'reminder' ? { ok: true } : checkBudget({ purpose: 'routine', userId: r.ownerId, channelId: r.channelId, exempt: false }, 'start');
    if (!budget.ok) {
      // Skip this occurrence rather than posting hours late once the budget resets.
      text = `⏸ Routine #${r.id} skipped: ${budget.message}`;
      log.warn(text);
      await poster?.({ channel: r.channelId, threadTs: r.threadTs, text }).catch(() => undefined);
    } else if (r.kind === 'reminder') {
      text = `⏰ *Reminder:* ${r.prompt}`;
      await poster?.({ channel: r.channelId, threadTs: r.threadTs, text });
    } else {
      const owner = await getUser(r.ownerId);
      const result = await runAgent({
        input: r.prompt,
        identity: {
          userId: r.ownerId,
          userName: owner?.realName ?? r.ownerId,
          channelId: r.channelId,
          channelName: null,
          threadTs: null,
          teamId: null,
          isDM: r.channelId.startsWith('D') || r.channelId.startsWith('U'),
          isPrivateChannel: false,
          timezone: r.timezone,
          surface: 'routine',
          isAdmin: false,
        },
        sessionId: null,
        readOnly: true,
        trigger: `routine:${r.id}`,
        extraInstructions: `You are running scheduled routine #${r.id}, set up by ${owner?.realName ?? r.ownerId}. Your reply will be posted automatically to <#${r.channelId}>. Do the task using your tools, then write the post: start with a one-line bold title, keep it skimmable, and cite sources. If there is genuinely nothing to report, say so in one line.`,
      });
      text = result.status === 'ok' ? result.text : `⚠️ Routine #${r.id} failed: ${result.error}`;
      await poster?.({
        channel: r.channelId,
        threadTs: r.threadTs,
        text,
        blocks: [
          { type: 'markdown', text: text.slice(0, 11_500) },
          { type: 'context', elements: [{ type: 'mrkdwn', text: `🔁 Routine #${r.id} · set up by <@${r.ownerId}> · \`/clawd routines\` to manage` }] },
        ],
      });
    }
    const done = !r.cron;
    getDb()
      .prepare('UPDATE routines SET last_run_at = ?, run_count = run_count + 1, last_result = ?, status = CASE WHEN ? THEN \'done\' ELSE status END WHERE id = ?')
      .run(now(), text.slice(0, 2000), done ? 1 : 0, id);
    return text;
  } catch (error) {
    log.error(`Routine #${id} failed: ${errMsg(error)}`);
    // One-shot jobs must not be retried every tick forever (each retry could be a full agent run).
    if (!r.cron) {
      getDb().prepare(`UPDATE routines SET status = 'done', last_run_at = ?, last_result = ? WHERE id = ?`).run(now(), `failed: ${errMsg(error)}`.slice(0, 2000), id);
    }
    return null;
  } finally {
    running.delete(id);
  }
}

function tick(): void {
  const due = getDb().prepare(`SELECT id FROM routines WHERE status = 'active' AND cron IS NULL AND run_at IS NOT NULL AND run_at <= ?`).all(now()) as { id: number }[];
  for (const { id } of due) void execute(id);
}

export function startScheduler(): void {
  for (const r of listRoutines()) scheduleCron(r);
  ticker = setInterval(tick, 20_000);
  ticker.unref?.();

  if (config.features.memory && validateCron(config.features.dreamCron)) {
    systemTasks.push(
      cron.schedule(config.features.dreamCron, () => void dream().catch((e) => log.error(`Dream failed: ${errMsg(e)}`)), { timezone: config.timezone }),
    );
  }
  systemTasks.push(
    cron.schedule('30 4 * * *', () => {
      const n = cleanupSessions(45);
      getDb().prepare('DELETE FROM pairing_codes WHERE expires_at < ?').run(now());
      getDb().prepare('DELETE FROM run_events WHERE created_at < ?').run(now() - 30 * 86400);
      if (n) log.info(`Housekeeping: removed ${n} stale sessions`);
    }),
  );
  log.info(`Scheduler started (${cronTasks.size} recurring routines)`);
}

export function stopScheduler(): void {
  ticker && clearInterval(ticker);
  cronTasks.forEach((t) => t.stop());
  cronTasks.clear();
  systemTasks.forEach((t) => t.stop());
  systemTasks.length = 0;
}

/** Plain-English rendering of common cron patterns for UI. */
export function describeCron(expr: string): string {
  const [min, hour, dom, mon, dow] = expr.split(/\s+/);
  const time = /^\d+$/.test(min ?? '') && /^\d+$/.test(hour ?? '') ? `${hour!.padStart(2, '0')}:${min!.padStart(2, '0')}` : null;
  if (time && dom === '*' && mon === '*') {
    if (dow === '*') return `every day at ${time}`;
    if (dow === '1-5') return `weekdays at ${time}`;
    const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    if (/^\d(,\d)*$/.test(dow ?? '')) return `every ${dow!.split(',').map((d) => days[Number(d) % 7]).join(', ')} at ${time}`;
  }
  return `cron \`${expr}\``;
}
