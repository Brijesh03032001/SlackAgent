/**
 * Ambient mode (opt-in per channel with `/clawd ambient on`).
 *
 * The bot quietly watches for questions that nobody has answered after AMBIENT_DELAY_MIN minutes.
 * If the team's history contains a confident answer (reranker score ≥ AMBIENT_MIN_SCORE), it replies
 * in the thread with the answer and links: "this was answered before". Otherwise it stays silent.
 * Rate-limited to one post per channel per 15 minutes, and only uses knowledge everyone in the
 * channel can already see.
 */
import type { WebClient } from '@slack/web-api';
import { z } from 'zod';
import { config } from '../config/index.js';
import { withUsageScope } from '../observability/usage.js';
import { formatHits, searchKnowledge } from '../knowledge/search.js';
import { getLLM } from '../llm/client.js';
import { completeJSON } from '../llm/json.js';
import { createLogger, errMsg } from '../logger.js';
import { isAmbient } from '../memory/prefs.js';
import { sanitizeOutbound } from '../security/sanitize.js';
import { humanizeSlackText } from './directory.js';
import { context, feedbackActions, markdown, sourcesLine } from './ui/blocks.js';

const log = createLogger('ambient');

interface Candidate {
  channelId: string;
  ts: string;
  userId: string;
  text: string;
  at: number;
}

const candidates = new Map<string, Candidate>();
const lastPost = new Map<string, number>();
let timer: NodeJS.Timeout | null = null;

export function looksLikeQuestion(text: string): boolean {
  const t = text.replace(/<[^>]+>/g, '').trim();
  if (t.length < 20 || t.length > 1200) return false;
  return /\?\s*$/.test(t) || /\?(\s|$)/.test(t) || /^(how|what|where|when|who|why|which|does|do|is|are|can|could|should|has|have|any(one|body))\b/i.test(t);
}

export function trackMessage(m: { channelId: string; ts: string; threadTs?: string; userId: string; text: string }): void {
  if (!config.features.ambient) return;
  if (m.threadTs && m.threadTs !== m.ts) {
    candidates.delete(`${m.channelId}:${m.threadTs}`); // someone replied
    return;
  }
  if (!isAmbient(m.channelId) || !looksLikeQuestion(m.text)) return;
  candidates.set(`${m.channelId}:${m.ts}`, { ...m, at: Date.now() });
}

const AnswerSchema = z.object({ answerable: z.boolean(), answer: z.string().max(1500) });

function consider(web: WebClient, c: Candidate): Promise<void> {
  return withUsageScope({ purpose: 'ambient', userId: null, channelId: c.channelId, runId: null, exempt: false }, () => considerInScope(web, c));
}

async function considerInScope(web: WebClient, c: Candidate): Promise<void> {
  if (Date.now() - (lastPost.get(c.channelId) ?? 0) < 15 * 60_000) return;
  const replies = await web.conversations.replies({ channel: c.channelId, ts: c.ts, limit: 2 }).catch(() => null);
  if ((replies?.messages?.length ?? 0) > 1) return; // answered meanwhile

  const question = await humanizeSlackText(c.text);
  // Only knowledge from this channel or public channels: everyone here can see it.
  const hits = (await searchKnowledge({ query: question, privateAccess: new Set([c.channelId]), limit: 5 })).filter((h) => !(h.channelId === c.channelId && h.tsStart === c.ts));
  const top = hits[0];
  if (!top || (top.rerankScore !== undefined && top.rerankScore < config.features.ambientMinScore)) return;

  const result = await completeJSON(getLLM(), {
    system: `You help a Slack team by answering unanswered questions ONLY from their past conversations. If the sources don't clearly answer the question, set answerable=false. Never guess.`,
    prompt: `Question from a teammate:\n${question}\n\nPast conversations:\n${formatHits(hits, 700)}\n\nOutput {"answerable": bool, "answer": "2-4 sentence answer in Markdown that links the source(s) inline as [#channel](permalink)"}`,
    schema: AnswerSchema,
    maxTokens: 600,
  });
  if (!result.answerable || !result.answer.trim()) return;

  lastPost.set(c.channelId, Date.now());
  const text = sanitizeOutbound(result.answer);
  const sources = sourcesLine(hits.slice(0, 3).map((h) => ({ title: `#${h.channelName}`, url: h.permalink, source: 'slack' as const })));
  await web.chat.postMessage({
    channel: c.channelId,
    thread_ts: c.ts,
    text,
    blocks: [
      context(`👋 This looked unanswered, so I checked past conversations:`),
      markdown(text),
      ...(sources ? [context(sources)] : []),
      feedbackActions(`ambient_${c.channelId}_${c.ts}`),
    ] as never,
    unfurl_links: false,
  });
  log.info(`Ambient answer posted in ${c.channelId}`);
}

export function startAmbient(web: WebClient): void {
  if (!config.features.ambient || timer) return;
  timer = setInterval(() => {
    const due = [...candidates.entries()].filter(([, c]) => Date.now() - c.at >= config.features.ambientDelayMs);
    for (const [key, c] of due) {
      candidates.delete(key);
      void consider(web, c).catch((e) => log.warn(`ambient: ${errMsg(e)}`));
    }
    // drop stale candidates
    for (const [key, c] of candidates) if (Date.now() - c.at > 6 * 3600_000) candidates.delete(key);
  }, 60_000);
  timer.unref?.();
}

export function stopAmbient(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
