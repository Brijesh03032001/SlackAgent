/**
 * Background memory formation (the "write path").
 *
 * After a conversation goes quiet for a few seconds, a fast model reads the new exchanges
 * together with the most related existing memories and emits operations:
 *   add        — a new durable fact/preference/decision
 *   update     — a fact changed → old memory is invalidated, new one supersedes it
 *   invalidate — a fact is no longer true
 *   profile    — a salient identity fact for the always-in-context `human` block
 * This is the mem0 reconcile loop + Zep-style temporal invalidation, run off the hot path
 * so replies never wait on it.
 */
import { z } from 'zod';
import { config } from '../config/index.js';
import { getLLM } from '../llm/client.js';
import { completeJSON } from '../llm/json.js';
import { createLogger, errMsg } from '../logger.js';
import { withUsageScope } from '../observability/usage.js';
import { containsSecret } from '../security/redact.js';
import { appendToBlock } from './blocks.js';
import { isIncognito } from './prefs.js';
import { addMemory, getMemory, invalidateMemory, isVisible, MEMORY_KINDS, searchMemories, supersedeMemory, type MemoryScope } from './store.js';

const log = createLogger('memory-extractor');

export interface Exchange {
  user: string;
  assistant: string;
}

export interface ExtractionJob {
  sessionId: string;
  userId: string;
  userName: string;
  channelId: string | null;
  channelName: string | null;
  isDM: boolean;
  /** Private channel or group DM: facts may stay in the channel but never become workspace-wide. */
  isPrivateChannel?: boolean;
  exchanges: Exchange[];
  sourceUrl?: string;
}

const OpSchema = z.object({
  operations: z
    .array(
      z.discriminatedUnion('op', [
        z.object({
          op: z.literal('add'),
          scope: z.enum(['user', 'channel', 'team']),
          kind: z.enum(MEMORY_KINDS as [string, ...string[]]),
          content: z.string().min(3).max(600),
          importance: z.number().min(1).max(10).default(5),
        }),
        z.object({ op: z.literal('update'), id: z.string(), content: z.string().min(3).max(600), importance: z.number().min(1).max(10).optional() }),
        z.object({ op: z.literal('invalidate'), id: z.string(), reason: z.string().optional() }),
        z.object({ op: z.literal('profile'), content: z.string().min(3).max(200) }),
      ]),
    )
    .max(12)
    .default([]),
});

const SYSTEM = `You are the memory manager for ${config.botName}, an AI teammate in Slack.
Read the new conversation and the existing related memories, then output memory operations.

SAVE only durable knowledge that will be useful in future conversations:
- the speaker's role, projects, expertise, responsibilities, working preferences (tone, format, tools, timezone)
- team or project facts, conventions, owners, deadlines, commitments, and decisions
- explicit requests like "remember that…"

DO NOT SAVE:
- small talk, one-off requests, or anything only relevant to this single answer
- anything the assistant said that the user didn't confirm
- secrets, credentials, passwords, API keys
- sensitive personal data: health, finances, grades or student records, government IDs, or private details about other people

SCOPES: "user" = about the speaker personally. "channel" = only relevant to this channel/project. "team" = workspace-wide facts or decisions.

OPERATIONS:
- {"op":"add","scope":"user|channel|team","kind":"fact|preference|event|decision|procedure","content":"<self-contained sentence naming people explicitly>","importance":1-10}
- {"op":"update","id":"<existing id>","content":"<corrected full statement>"} when an existing memory changed
- {"op":"invalidate","id":"<existing id>","reason":"…"} when an existing memory is no longer true
- {"op":"profile","content":"<short identity fact for the user's profile, e.g. 'Role: data engineer on the payments team'>"} — rare, only for core identity facts
Never duplicate an existing memory. Prefer update over add when it's the same topic. Most turns need zero operations.
Output: {"operations":[...]}`;

const pending = new Map<string, { job: ExtractionJob; timer: NodeJS.Timeout }>();
const DEBOUNCE_MS = 12_000;
let inFlight = 0;

/** Queue an exchange for memory extraction (debounced per session so bursts become one call). */
export function scheduleExtraction(job: ExtractionJob): void {
  if (!config.features.memory || isIncognito(job.userId)) return;
  const existing = pending.get(job.sessionId);
  if (existing) {
    clearTimeout(existing.timer);
    existing.job.exchanges.push(...job.exchanges);
    existing.job.sourceUrl = job.sourceUrl ?? existing.job.sourceUrl;
  }
  const entry = existing ?? { job, timer: undefined as unknown as NodeJS.Timeout };
  entry.timer = setTimeout(() => {
    pending.delete(job.sessionId);
    void runExtraction(entry.job);
  }, DEBOUNCE_MS);
  entry.timer.unref?.();
  pending.set(job.sessionId, entry);
}

/** Run all queued extractions now (graceful shutdown). */
export async function flushExtractions(): Promise<void> {
  const jobs = [...pending.values()];
  pending.clear();
  for (const { job, timer } of jobs) {
    clearTimeout(timer);
    await runExtraction(job);
  }
  while (inFlight > 0) await new Promise((r) => setTimeout(r, 100));
}

/** Background memory formation, billed to the person and channel the conversation was with. */
export function runExtraction(job: ExtractionJob): Promise<{ added: number; updated: number; invalidated: number }> {
  return withUsageScope({ purpose: 'memory', userId: job.userId, channelId: job.channelId, runId: null, exempt: false }, () => runExtractionInScope(job));
}

async function runExtractionInScope(job: ExtractionJob): Promise<{ added: number; updated: number; invalidated: number }> {
  const stats = { added: 0, updated: 0, invalidated: 0 };
  if (job.exchanges.length === 0) return stats;
  inFlight++;
  try {
    const viewer = { userId: job.userId, channelId: job.channelId };
    const userText = job.exchanges.map((e) => `${e.user}\n${e.assistant.slice(0, 500)}`).join('\n');
    const related = await searchMemories(userText, viewer, { k: 12, minScore: 0 });
    // The model may only touch memories this person can see (never someone else's private memory).
    const mayEdit = (id: string) => {
      const m = getMemory(id);
      return Boolean(m && isVisible(m, viewer));
    };

    const transcript = job.exchanges
      .slice(-8)
      .map((e) => `${job.userName}: ${e.user.slice(0, 2000)}\n${config.botName}: ${e.assistant.slice(0, 1500)}`)
      .join('\n\n');
    const existing = related.length
      ? related.map((m) => `- [${m.id}] (${m.scope}/${m.kind}) ${m.content}`).join('\n')
      : '(none)';

    const result = await completeJSON(getLLM(), {
      system: SYSTEM,
      prompt: `Context: ${job.isDM ? 'direct message' : `channel #${job.channelName ?? job.channelId}`}; speaker: ${job.userName} (${job.userId}); date: ${new Date().toISOString().slice(0, 10)}.\n\nEXISTING MEMORIES:\n${existing}\n\nNEW CONVERSATION:\n${transcript}`,
      schema: OpSchema,
      model: config.llm.fastModel,
      maxTokens: 1500,
    });

    for (const op of result.operations) {
      try {
        if (op.op === 'add') {
          if (containsSecret(op.content)) continue;
          // Privacy: things said in a DM stay personal; channel memories need a channel.
          let scope = op.scope as MemoryScope;
          if (job.isDM && scope !== 'user') scope = 'user';
          if (job.isPrivateChannel && scope === 'team') scope = 'channel';
          if (scope === 'channel' && !job.channelId) scope = 'user';
          const scopeId = scope === 'user' ? job.userId : scope === 'channel' ? job.channelId! : 'global';
          await addMemory({
            scope,
            scopeId,
            kind: op.kind as never,
            content: op.content,
            importance: op.importance,
            source: `conversation:${job.sessionId}`,
            sourceUrl: job.sourceUrl,
            createdBy: job.userId,
          });
          stats.added++;
        } else if (op.op === 'update' && mayEdit(op.id)) {
          if (containsSecret(op.content)) continue;
          if (await supersedeMemory(op.id, op.content, { importance: op.importance })) stats.updated++;
        } else if (op.op === 'invalidate' && mayEdit(op.id)) {
          invalidateMemory(op.id);
          stats.invalidated++;
        } else if (op.op === 'profile') {
          if (!containsSecret(op.content)) appendToBlock('human', { userId: job.userId }, op.content, 'memory-extractor');
        }
      } catch (error) {
        log.warn(`Memory op failed: ${errMsg(error)}`);
      }
    }
    if (stats.added + stats.updated + stats.invalidated > 0) {
      log.info(`Memory updated for ${job.userId}: +${stats.added} ~${stats.updated} -${stats.invalidated}`);
    }
  } catch (error) {
    log.warn(`Memory extraction failed: ${errMsg(error)}`);
  } finally {
    inFlight--;
  }
  return stats;
}
