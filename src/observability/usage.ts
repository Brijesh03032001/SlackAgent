/**
 * Spend ledger and budgets.
 *
 * Every model call (chat, embeddings, rerank) is recorded with its cost: the exact figure
 * CreateAI reports when it does, otherwise an estimate from learned rates (pricing.ts).
 * Calls are attributed to a *usage scope* — who it was for, which channel, which run, and
 * why (purpose) — carried through async code with AsyncLocalStorage, so deep call sites
 * (memory recall, search, compaction) need no extra parameters.
 *
 * Budgets (config.budget, US dollars per day in the bot's timezone):
 *  - Background work (memory, indexing, ambient, routines, nightly cleanup) pauses at
 *    BACKGROUND_BUDGET_PERCENT of the daily budget, keeping the rest for people.
 *  - At 100% only admins (and the local CLI) can start new conversations until midnight.
 *  - Each person has their own daily cap.
 *  - A conversation that started under budget is allowed to finish; a runaway guard stops
 *    anything at 125% of the daily budget.
 *  - CreateAI's own monthly project budget (reported on /query responses) is respected
 *    too: background pauses at 95%, everything stops at 100% (CreateAI rejects it anyway).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { config } from '../config/index.js';
import { getDb, kvGet, kvSet, now } from '../db/index.js';
import { estimateCost } from '../llm/pricing.js';
import { createLogger, errMsg } from '../logger.js';

const log = createLogger('usage');

export type Purpose =
  | 'chat' // a person's conversation turn
  | 'subagent'
  | 'compaction' // summarising long history during a turn
  | 'reaction' // 🧠 / 📌 on a message
  | 'routine'
  | 'ambient'
  | 'memory' // background memory formation
  | 'dream' // nightly consolidation
  | 'index' // knowledge indexing
  | 'eval'
  | 'other';

const BACKGROUND: ReadonlySet<Purpose> = new Set(['routine', 'ambient', 'memory', 'dream', 'index']);
export const isBackground = (p: Purpose): boolean => BACKGROUND.has(p);

export interface UsageScope {
  purpose: Purpose;
  userId?: string | null;
  channelId?: string | null;
  runId?: string | null;
  /** Admins and the local CLI: not limited by the daily or per-person budgets. */
  exempt?: boolean;
}

const als = new AsyncLocalStorage<UsageScope>();

/** Runs `fn` with a usage scope; fields not given are inherited from the enclosing scope. */
export function withUsageScope<T>(scope: Partial<UsageScope>, fn: () => T): T {
  const parent = als.getStore();
  return als.run({ purpose: 'other', ...parent, ...scope }, fn);
}

export function currentScope(): UsageScope {
  return als.getStore() ?? { purpose: 'other' };
}

/** Attaches the run id once the run exists (the scope object belongs to this run only). */
export function setScopeRunId(runId: string): void {
  const store = als.getStore();
  if (store) store.runId = runId;
}

/** YYYY-MM-DD in the bot's timezone. */
export function dayKey(atMs = Date.now()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: config.timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(atMs));
}

// ---------------------------------------------------------------- recording

export interface UsageEntry {
  model: string;
  promptTokens: number;
  completionTokens: number;
  cachedTokens?: number;
  /** Exact cost reported by CreateAI; estimated from rates when absent. */
  costUsd?: number;
  purpose?: Purpose;
}

export function recordUsage(entry: UsageEntry): number {
  const scope = currentScope();
  const estimated = entry.costUsd === undefined;
  const cost = estimated ? estimateCost(entry.model, entry.promptTokens, entry.completionTokens) : entry.costUsd!;
  try {
    getDb()
      .prepare(
        `INSERT INTO llm_usage(at, day, purpose, model, user_id, channel_id, run_id, prompt_tokens, completion_tokens, cached_tokens, cost_usd, estimated)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        now(),
        dayKey(),
        entry.purpose ?? scope.purpose,
        entry.model,
        scope.userId ?? null,
        scope.channelId ?? null,
        scope.runId ?? null,
        entry.promptTokens,
        entry.completionTokens,
        entry.cachedTokens ?? 0,
        cost,
        estimated ? 1 : 0,
      );
    void checkThresholds();
  } catch (error) {
    log.warn(`Could not record usage: ${errMsg(error)}`);
  }
  return cost;
}

// ---------------------------------------------------------------- queries

export function spentOn(day: string, userId?: string): number {
  const row = getDb()
    .prepare(`SELECT COALESCE(SUM(cost_usd), 0) c FROM llm_usage WHERE day = ? ${userId ? 'AND user_id = ?' : ''}`)
    .get(...(userId ? [day, userId] : [day])) as { c: number };
  return row.c;
}

export function spentToday(userId?: string): number {
  return spentOn(dayKey(), userId);
}

/** Cost of a run, including its sub-agent runs. */
export function runCost(runId: string): number {
  const row = getDb()
    .prepare(
      `SELECT COALESCE(SUM(cost_usd), 0) c FROM llm_usage WHERE run_id = ? OR run_id IN (SELECT id FROM runs WHERE parent_id = ?)`,
    )
    .get(runId, runId) as { c: number };
  return row.c;
}

// ---------------------------------------------------------------- CreateAI project budget

export interface ProjectBudget {
  limitUsd: number;
  usedUsd: number;
  percent: number;
  /** Unix seconds when CreateAI last reported it. */
  at: number;
}

const PROJECT_KEY = 'createai:project_budget';

/** Called with the usage block of any /query response (it carries the project's monthly budget). */
export function noteProjectBudget(metric: { cost_per_month?: unknown; cost_per_month_used?: unknown; cost_per_month_percent_used?: unknown } | undefined): void {
  if (!metric || typeof metric.cost_per_month !== 'number' || typeof metric.cost_per_month_used !== 'number') return;
  const percent = typeof metric.cost_per_month_percent_used === 'number' ? metric.cost_per_month_percent_used : (metric.cost_per_month_used / Math.max(metric.cost_per_month, 1e-9)) * 100;
  setProjectBudget({ limitUsd: metric.cost_per_month, usedUsd: metric.cost_per_month_used, percent, at: now() });
}

/** CreateAI said the monthly budget is used up. */
export function noteProjectBudgetExhausted(): void {
  const prev = projectBudget();
  setProjectBudget({ limitUsd: prev?.limitUsd ?? 0, usedUsd: prev?.limitUsd ?? 0, percent: 100, at: now() });
}

function setProjectBudget(b: ProjectBudget): void {
  try {
    kvSet(PROJECT_KEY, JSON.stringify(b));
    void checkThresholds();
  } catch {
    /* no database yet */
  }
}

/** Last known CreateAI project budget for this calendar month (null if unknown or from an earlier month). */
export function projectBudget(): ProjectBudget | null {
  try {
    const raw = kvGet(PROJECT_KEY);
    if (!raw) return null;
    const b = JSON.parse(raw) as ProjectBudget;
    // CreateAI resets budgets on the 1st (Arizona time); ignore a reading from a previous month.
    const month = (sec: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Phoenix', year: 'numeric', month: '2-digit' }).format(new Date(sec * 1000));
    return month(b.at) === month(now()) ? b : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- budgets

export type BudgetBlock = 'user' | 'daily' | 'background' | 'project' | 'runaway';

export interface BudgetStatus {
  ok: boolean;
  reason?: BudgetBlock;
  /** Friendly explanation for people. */
  message?: string;
}

export class BudgetExceededError extends Error {
  constructor(readonly status: BudgetStatus) {
    super(status.message ?? 'Budget reached');
    this.name = 'BudgetExceededError';
  }
}

const usd = (n: number) => `$${n < 10 ? n.toFixed(2) : n.toFixed(0)}`;

/**
 * Checks whether work for `scope` may spend money.
 *  - phase 'start': before a person's conversation starts (all limits apply).
 *  - phase 'call': before each model call (background limits, runaway and project guards).
 */
export function checkBudget(scope: UsageScope = currentScope(), phase: 'start' | 'call' = 'call'): BudgetStatus {
  const project = projectBudget();
  if (project && project.percent >= 100) {
    return { ok: false, reason: 'project', message: "The CreateAI project's monthly budget is used up, so I can't answer until it resets on the 1st. A project owner can request a higher limit in CreateAI." };
  }
  const background = isBackground(scope.purpose);
  if (background && project && project.percent >= 95) {
    return { ok: false, reason: 'project', message: `Paused: the CreateAI project has used ${project.percent.toFixed(0)}% of its monthly budget.` };
  }
  if (scope.exempt) return { ok: true };

  const { dailyUsd, userDailyUsd, backgroundPercent } = config.budget;
  const today = dailyUsd > 0 ? spentToday() : 0;
  if (dailyUsd > 0) {
    if (background && today >= (dailyUsd * backgroundPercent) / 100) {
      return { ok: false, reason: 'background', message: `Paused: background work stops at ${backgroundPercent}% of the ${usd(dailyUsd)} daily budget.` };
    }
    if (today >= dailyUsd * 1.25) {
      return { ok: false, reason: 'runaway', message: `I've stopped: today's spending (${usd(today)}) is well past the ${usd(dailyUsd)} daily budget.` };
    }
    if (phase === 'start' && today >= dailyUsd) {
      return { ok: false, reason: 'daily', message: `I've reached today's ${usd(dailyUsd)} AI budget for this workspace, so only admins can use me until midnight. Sorry about that!` };
    }
  }
  if (phase === 'start' && !background && userDailyUsd > 0 && scope.userId) {
    const mine = spentToday(scope.userId);
    if (mine >= userDailyUsd) {
      return { ok: false, reason: 'user', message: `You've used today's ${usd(userDailyUsd)} personal AI budget (${usd(mine)}). It resets at midnight. An admin can raise USER_DAILY_BUDGET_USD.` };
    }
  }
  return { ok: true };
}

// ---------------------------------------------------------------- admin notices

type Notifier = (text: string) => Promise<void>;
let notifier: Notifier | null = null;

/** The Slack app registers a function that DMs the admins. */
export function setBudgetNotifier(fn: Notifier | null): void {
  notifier = fn;
}

let checking = false;

/** Sends each notice at most once (per day for daily ones, per month for the project one). */
async function checkThresholds(): Promise<void> {
  if (checking) return;
  checking = true;
  try {
    const notices: Array<{ key: string; text: string }> = [];
    const { dailyUsd, backgroundPercent } = config.budget;
    const day = dayKey();
    if (dailyUsd > 0) {
      const today = spentToday();
      if (today >= dailyUsd) {
        notices.push({ key: `budget_notice:${day}:100`, text: `🛑 ${config.botName} reached today's ${usd(dailyUsd)} budget (${usd(today)} spent). Until midnight only admins can start conversations. Raise DAILY_BUDGET_USD to change this.` });
      } else if (today >= (dailyUsd * backgroundPercent) / 100) {
        notices.push({ key: `budget_notice:${day}:bg`, text: `⚠️ ${config.botName} has used ${usd(today)} of its ${usd(dailyUsd)} daily budget (${backgroundPercent}%). Background work (memory, indexing, ambient answers, routines) is paused until midnight; people can still ask questions. \`/clawd usage\` shows where it went.` });
      }
    }
    const project = projectBudget();
    if (project && project.percent >= 90) {
      const month = day.slice(0, 7);
      notices.push({ key: `budget_notice:project:${month}:90`, text: `⚠️ The CreateAI project has used ${project.percent.toFixed(0)}% of its ${usd(project.limitUsd)} monthly budget. Background work pauses at 95% and everything stops at 100% until the 1st. A project owner can request a higher limit in CreateAI.` });
    }
    for (const n of notices) {
      if (kvGet(n.key)) continue;
      kvSet(n.key, String(now()));
      log.warn(n.text);
      if (notifier) await notifier(n.text).catch((error) => log.warn(`Budget notice not delivered: ${errMsg(error)}`));
    }
  } catch (error) {
    log.debug(`threshold check failed: ${errMsg(error)}`);
  } finally {
    checking = false;
  }
}

// ---------------------------------------------------------------- reports

export interface UsageReport {
  day: string;
  today: number;
  week: number;
  month: number;
  dailyUsd: number;
  userDailyUsd: number;
  byPurpose: Array<{ purpose: string; cost: number; calls: number }>;
  byUser: Array<{ userId: string; cost: number }>;
  byModel: Array<{ model: string; cost: number; calls: number }>;
  estimatedShare: number;
  avgTurnCost: number | null;
  project: ProjectBudget | null;
}

export function usageReport(): UsageReport {
  const db = getDb();
  const day = dayKey();
  const since = (days: number) => dayKey(Date.now() - (days - 1) * 86_400_000);
  const sum = (fromDay: string) => (db.prepare('SELECT COALESCE(SUM(cost_usd), 0) c FROM llm_usage WHERE day >= ?').get(fromDay) as { c: number }).c;
  const week = since(7);
  const byPurpose = db
    .prepare('SELECT purpose, SUM(cost_usd) cost, COUNT(*) calls FROM llm_usage WHERE day = ? GROUP BY purpose ORDER BY cost DESC')
    .all(day) as UsageReport['byPurpose'];
  const byUser = db
    .prepare('SELECT user_id userId, SUM(cost_usd) cost FROM llm_usage WHERE day = ? AND user_id IS NOT NULL GROUP BY user_id ORDER BY cost DESC LIMIT 5')
    .all(day) as UsageReport['byUser'];
  const byModel = db
    .prepare('SELECT model, SUM(cost_usd) cost, COUNT(*) calls FROM llm_usage WHERE day >= ? GROUP BY model ORDER BY cost DESC')
    .all(week) as UsageReport['byModel'];
  const est = db.prepare('SELECT COALESCE(SUM(CASE WHEN estimated = 1 THEN cost_usd END), 0) e, COALESCE(SUM(cost_usd), 0) t FROM llm_usage WHERE day >= ?').get(week) as { e: number; t: number };
  const turns = db
    .prepare(`SELECT AVG(cost_usd) a FROM runs WHERE parent_id IS NULL AND cost_usd IS NOT NULL AND started_at >= ? AND trigger NOT LIKE 'routine:%'`)
    .get(now() - 7 * 86_400) as { a: number | null };
  return {
    day,
    today: sum(day),
    week: sum(week),
    month: sum(since(30)),
    dailyUsd: config.budget.dailyUsd,
    userDailyUsd: config.budget.userDailyUsd,
    byPurpose,
    byUser,
    byModel,
    estimatedShare: est.t > 0 ? est.e / est.t : 0,
    avgTurnCost: turns.a,
    project: projectBudget(),
  };
}

/** Formats dollars for people: $0.0123 for tiny amounts, $1.23 otherwise. */
export function formatUsd(n: number): string {
  if (n === 0) return '$0';
  if (n < 0.0001) return '<$0.0001';
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}

/**
 * The spend report as lines of Slack-style markdown. Admins get the workspace view;
 * everyone else sees only their own use. `mention` renders a user id (Slack: <@U…>).
 */
export function formatUsageReport(opts: { admin: boolean; userId: string; mention?: (userId: string) => string }): string[] {
  const r = usageReport();
  const mention = opts.mention ?? ((id: string) => `<@${id}>`);
  const pct = (spent: number, limit: number) => (limit > 0 ? ` (${Math.round((spent / limit) * 100)}%)` : '');
  const mine = spentToday(opts.userId);
  const lines = [
    `*Your AI use today:* ${formatUsd(mine)}${r.userDailyUsd > 0 && !opts.admin ? ` of your ${formatUsd(r.userDailyUsd)} daily budget${pct(mine, r.userDailyUsd)}` : ''}`,
  ];
  if (!opts.admin) return lines;
  lines.push(
    `*Workspace today:* ${formatUsd(r.today)}${r.dailyUsd > 0 ? ` of ${formatUsd(r.dailyUsd)}${pct(r.today, r.dailyUsd)} · background pauses at ${config.budget.backgroundPercent}%` : ' (no daily limit)'}`,
    `*Last 7 days:* ${formatUsd(r.week)} · *last 30 days:* ${formatUsd(r.month)}${r.avgTurnCost !== null ? ` · average conversation turn ${formatUsd(r.avgTurnCost)}` : ''}`,
  );
  if (r.project) {
    const age = Math.round((now() - r.project.at) / 60);
    lines.push(`*CreateAI project this month:* ${formatUsd(r.project.usedUsd)} of ${formatUsd(r.project.limitUsd)} (${r.project.percent.toFixed(1)}%)${age > 5 ? ` · as of ${age < 120 ? `${age} min` : `${Math.round(age / 60)} h`} ago` : ''}`);
  }
  if (r.byPurpose.length) lines.push(`*Today by activity:* ${r.byPurpose.map((p) => `${p.purpose} ${formatUsd(p.cost)} (${p.calls})`).join(' · ')}`);
  if (r.byUser.length) lines.push(`*Top people today:* ${r.byUser.map((u) => `${mention(u.userId)} ${formatUsd(u.cost)}`).join(' · ')}`);
  if (r.byModel.length) lines.push(`*Models, last 7 days:* ${r.byModel.map((m) => `\`${m.model}\` ${formatUsd(m.cost)}`).join(' · ')}`);
  if (r.estimatedShare > 0.005) lines.push(`_${Math.round(r.estimatedShare * 100)}% of the 7-day total is estimated (CreateAI doesn't report a cost for embeddings); the rest is CreateAI's own figure._`);
  return lines;
}
