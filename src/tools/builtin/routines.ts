import { z } from 'zod';
import { addRoutine, describeCron, listRoutines, setRoutineStatus, validateCron } from '../../scheduler/index.js';
import { getWeb, requireWeb } from '../../slack/directory.js';
import { defineTool, type ToolContext } from '../registry.js';
import { resolveTarget } from './slack.js';

async function defaultChannel(ctx: ToolContext): Promise<string> {
  if (ctx.channelId) return ctx.channelId;
  const im = await requireWeb().conversations.open({ users: ctx.userId });
  return im.channel!.id!;
}

export const createRoutineTool = defineTool({
  name: 'create_routine',
  deferred: true,
  triggers: /\b(every|daily|weekly|monthly|each (morning|day|week|monday|friday)|weekdays?|routine|recurring|digest|standup)\b/i,
  description:
    'Schedule a recurring (or one-time) AI task: at each run you will execute `prompt` with read-only tools and post the result. E.g. "every weekday 9am: summarize yesterday in #eng into #standup". Convert the schedule to a 5-field cron in the user\'s timezone (e.g. "0 9 * * 1-5"), or give run_at for a one-off.',
  input: z.object({
    prompt: z.string().min(10).max(2000).describe('Self-contained instructions for each run'),
    cron: z.string().optional().describe('5-field cron, minute hour day month weekday, in the user timezone'),
    run_at: z.string().optional().describe('For one-off runs: ISO 8601 with offset'),
    post_to: z.string().optional().describe('Where to post results: "#channel", "me", or omit for the current conversation'),
  }),
  risk: 'write',
  category: 'routines',
  enabled: () => Boolean(getWeb()),
  label: () => 'Creating a routine',
  approval: (a, ctx) => ({
    title: `Create a routine ${a.cron ? `(${describeCron(a.cron)}, ${ctx.timezone})` : `at ${a.run_at}`}`,
    detail: `*Posts to:* ${a.post_to ?? 'this conversation'}\n*Each run:* ${a.prompt}`,
  }),
  async run(args, ctx) {
    if (!args.cron && !args.run_at) return 'Provide cron (recurring) or run_at (one-off).';
    if (args.cron && !validateCron(args.cron)) return `"${args.cron}" is not a valid 5-field cron expression.`;
    const runAt = args.run_at ? Math.floor(Date.parse(args.run_at) / 1000) : null;
    if (args.run_at && Number.isNaN(runAt)) return `Invalid run_at: ${args.run_at}`;
    const channelId = args.post_to ? (await resolveTarget(args.post_to, ctx))?.channelId : await defaultChannel(ctx);
    if (!channelId) return `Could not find "${args.post_to}".`;
    const r = addRoutine({
      kind: 'routine',
      ownerId: ctx.userId,
      channelId,
      threadTs: null,
      prompt: args.prompt,
      cron: args.cron ?? null,
      runAt,
      timezone: ctx.timezone,
    });
    return `Routine #${r.id} created — ${r.cron ? describeCron(r.cron) : `runs once at ${args.run_at}`} (${ctx.timezone}), posting to <#${channelId}>.`;
  },
});

export const setReminderTool = defineTool({
  name: 'set_reminder',
  deferred: true,
  triggers: /\b(remind|reminder|don'?t let me forget|nudge me)\b/i,
  description: 'Remind the user (or a channel) about something at a specific time. Give run_at as ISO 8601 with offset, computed from the current time in the prompt.',
  input: z.object({
    text: z.string().min(1).max(1000),
    run_at: z.string().describe('ISO 8601 with offset, e.g. 2026-03-04T15:30:00-07:00'),
    target: z.string().optional().describe('"me" (default) or "#channel"'),
  }),
  risk: 'write',
  category: 'routines',
  enabled: () => Boolean(getWeb()),
  label: () => 'Setting a reminder',
  approval: (a) => (!a.target || /^me$/i.test(a.target) ? null : { title: `Post a reminder in ${a.target} at ${a.run_at}`, detail: a.text }),
  async run(args, ctx) {
    const at = Date.parse(args.run_at);
    if (Number.isNaN(at)) return `Invalid time: ${args.run_at}`;
    const channelId = args.target && !/^me$/i.test(args.target) ? (await resolveTarget(args.target, ctx))?.channelId : await defaultChannel(ctx).catch(() => ctx.userId);
    if (!channelId) return `Could not find "${args.target}".`;
    const r = addRoutine({
      kind: 'reminder',
      ownerId: ctx.userId,
      channelId,
      threadTs: null,
      prompt: args.text,
      cron: null,
      runAt: Math.floor(at / 1000),
      timezone: ctx.timezone,
    });
    return `Reminder #${r.id} set for ${new Date(at).toLocaleString('en-US', { timeZone: ctx.timezone })} (${ctx.timezone}).`;
  },
});

export const listRoutinesTool = defineTool({
  name: 'list_routines',
  deferred: true,
  triggers: /\b(routines?|reminders?|scheduled|recurring)\b/i,
  description: "List the user's scheduled routines and reminders (and those posting to this channel).",
  input: z.object({}),
  risk: 'read',
  category: 'routines',
  label: () => 'Listing routines',
  async run(_args, ctx) {
    const mine = listRoutines({ ownerId: ctx.userId });
    const here = ctx.channelId ? listRoutines({ channelId: ctx.channelId }).filter((r) => r.ownerId !== ctx.userId) : [];
    const all = [...mine, ...here];
    if (!all.length) return 'No active routines or reminders.';
    return all
      .map((r) => `#${r.id} [${r.kind}${r.status === 'paused' ? ', paused' : ''}] ${r.cron ? describeCron(r.cron) : new Date((r.runAt ?? 0) * 1000).toISOString()} → <#${r.channelId}>: ${r.prompt.slice(0, 120)} (owner <@${r.ownerId}>, ran ${r.runCount}×)`)
      .join('\n');
  },
});

export const cancelRoutineTool = defineTool({
  name: 'cancel_routine',
  deferred: true,
  triggers: /\b(cancel|stop|turn off|disable|delete|remove)\b.{0,40}\b(routine|reminder|digest|schedule|recurring|post(ing)?)\b/i,
  description: 'Cancel (or pause) a routine or reminder by id. Only its owner or an admin can do this.',
  input: z.object({ id: z.number().int(), pause: z.boolean().optional().describe('Pause instead of cancelling') }),
  risk: 'write',
  category: 'routines',
  label: (a) => `Cancelling routine #${a.id}`,
  async run(args, ctx) {
    const ok = setRoutineStatus(args.id, args.pause ? 'paused' : 'cancelled', ctx.userId);
    return ok ? `Routine #${args.id} ${args.pause ? 'paused' : 'cancelled'}.` : `Routine #${args.id} not found or not yours.`;
  },
});

export const routineTools = [createRoutineTool, setReminderTool, listRoutinesTool, cancelRoutineTool];
