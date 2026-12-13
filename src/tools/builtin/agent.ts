import { z } from 'zod';
import { runAgent } from '../../agent/runtime.js';
import { config } from '../../config/index.js';
import { defineTool } from '../registry.js';

/**
 * Orchestrator–worker pattern: the main agent spins up focused, read-only sub-agents with a fresh
 * context window (and the faster model). Several delegate calls in one turn run in parallel.
 */
export const delegateTool = defineTool({
  name: 'delegate',
  deferred: true,
  triggers: /\b(research|investigate|deep dive|compare|analy[sz]e|across (all|every|several|multiple)|each of|report on|audit)\b/i,
  description:
    'Hand a focused research task to a read-only sub-agent with its own context window. It can search Slack history, memory, and read-only connected tools, then returns a concise report. Call several times in one turn to research in parallel.',
  input: z.object({
    task: z.string().min(10).describe('A complete, self-contained brief: what to find out, where to look, and what to return'),
  }),
  risk: 'read',
  category: 'agent',
  timeoutMs: 180_000,
  enabled: (ctx) => ctx.depth === 0,
  label: (a) => `Sub-agent researching: ${a.task.slice(0, 60)}${a.task.length > 60 ? '…' : ''}`,
  async run(args, ctx) {
    ctx.emit({ type: 'subagent', task: args.task, status: 'start' });
    const result = await runAgent({
      input: args.task,
      identity: {
        userId: ctx.userId,
        userName: ctx.userName,
        channelId: ctx.channelId,
        channelName: ctx.channelName,
        threadTs: ctx.threadTs,
        teamId: ctx.teamId,
        isDM: !ctx.channelId || ctx.channelId.startsWith('D'),
        isPrivateChannel: false,
        timezone: ctx.timezone,
        surface: 'subagent',
        isAdmin: false,
      },
      sessionId: null,
      llm: ctx.llm,
      model: config.llm.fastModel,
      readOnly: true,
      depth: ctx.depth + 1,
      parentRunId: ctx.runId,
      trigger: 'subagent',
      signal: ctx.signal,
      extraInstructions:
        'You are a research sub-agent working for another assistant. Investigate the brief thoroughly with your tools, then reply with a compact report: key findings as bullets, each with its source link, and a final line listing anything you could not determine. No pleasantries.',
      onEvent: (e) => {
        if (e.type === 'tool_start') ctx.emit({ type: 'status', text: `↳ ${e.label}` });
      },
    });
    ctx.emit({ type: 'subagent', task: args.task, status: 'end' });
    result.citations.forEach((c) => ctx.cite(c));
    if (result.status !== 'ok') return `Sub-agent failed: ${result.error ?? 'unknown error'}`;
    return result.text;
  },
});

export const agentTools = [delegateTool];
