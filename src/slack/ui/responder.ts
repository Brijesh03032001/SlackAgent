/**
 * Live response rendering in Slack.
 *
 * Two strategies, chosen per conversation:
 *  - native: Slack's streaming API (chat.startStream / appendStream / stopStream) for token-by-token
 *            text. Tool activity is shown via the assistant status line ("is searching Slack…") in
 *            assistant threads, or a small live status message that disappears at the end.
 *  - update: post a placeholder and edit it ~1×/s with the text so far plus a live tool timeline
 *            and a Stop button. Works everywhere.
 * If native streaming fails at any point we fall back to update mode without losing text.
 */
import type { WebClient } from '@slack/web-api';
import type { AgentEvent } from '../../agent/events.js';
import type { RunResult } from '../../agent/runtime.js';
import { config } from '../../config/index.js';
import { createLogger, errMsg } from '../../logger.js';
import { sanitizeOutbound } from '../../security/sanitize.js';
import { context, feedbackActions, footerLine, markdown, sourcesLine, splitMarkdown, stopActions, type Block } from './blocks.js';

const log = createLogger('responder');
const FLUSH_MS = 1000;

export interface ResponderOptions {
  channel: string;
  threadTs?: string;
  userId: string;
  teamId: string | null;
  turnId: string;
  native: boolean;
  setStatus?: (status: string) => Promise<unknown>;
}

interface TimelineItem {
  id: string;
  label: string;
  state: 'running' | 'ok' | 'error' | 'waiting';
  ms?: number;
}

export class SlackResponder {
  private text = '';
  private timeline: TimelineItem[] = [];
  private status = 'Thinking…';
  private ts: string | null = null;
  private statusTs: string | null = null;
  private streamer: { append(a: { markdown_text: string }): Promise<unknown>; stop(a?: { blocks?: Block[]; markdown_text?: string }): Promise<unknown> } | null = null;
  private mode: 'native' | 'update';
  private flushTimer: NodeJS.Timeout | null = null;
  private lastFlush = 0;
  private pendingNative = '';
  /** ts of the natively streamed message (from the first append response), so fallbacks edit it instead of double-posting. */
  private streamTs: string | null = null;
  private chain: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(
    private web: WebClient,
    private o: ResponderOptions,
  ) {
    const canNative = config.features.nativeStreaming && typeof (web as unknown as { chatStream?: unknown }).chatStream === 'function' && Boolean(o.teamId);
    // chat.startStream requires a thread_ts, so top-level DM replies use live edits instead.
    this.mode = o.native && canNative && Boolean(o.threadTs) ? 'native' : 'update';
  }

  async start(): Promise<void> {
    if (this.mode === 'native') {
      await this.setStatus('is thinking…');
      return;
    }
    await this.postPlaceholder();
  }

  onEvent(e: AgentEvent): void {
    if (this.closed) return;
    switch (e.type) {
      case 'text':
        this.text += e.delta;
        if (this.mode === 'native') this.pendingNative += e.delta;
        break;
      case 'tool_start':
        this.timeline.push({ id: e.id, label: e.label, state: 'running' });
        this.status = e.label;
        void this.setStatus(`is ${lowerFirst(e.label)}…`);
        break;
      case 'tool_end': {
        const item = this.timeline.find((t) => t.id === e.id);
        if (item) {
          item.state = e.ok ? 'ok' : 'error';
          item.ms = e.durationMs;
        }
        break;
      }
      case 'approval': {
        const item = [...this.timeline].reverse().find((t) => t.state === 'running' || t.state === 'waiting');
        if (item) item.state = e.status === 'requested' ? 'waiting' : e.status === 'approved' ? 'running' : 'error';
        if (e.status === 'requested') this.status = 'Waiting for your approval';
        break;
      }
      case 'status':
        this.status = e.text;
        void this.setStatus(e.text);
        break;
      case 'memory':
        if (e.action === 'recalled') this.status = `Recalled ${e.count} memor${e.count === 1 ? 'y' : 'ies'}`;
        break;
      default:
        break;
    }
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return;
    const wait = Math.max(0, FLUSH_MS - (Date.now() - this.lastFlush));
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.enqueue(() => this.flush()).catch(() => undefined); // logged by the chain
    }, wait);
  }

  private enqueue(fn: () => Promise<void>): Promise<void> {
    const run = this.chain.then(fn);
    // live updates are best-effort; the final render (awaited by finish) sees its own error
    this.chain = run.catch((e) => {
      log.debug(`render error: ${errMsg(e)}`);
    });
    return run;
  }

  private async flush(): Promise<void> {
    if (this.closed) return;
    this.lastFlush = Date.now();
    if (this.mode === 'native') {
      await this.flushNative();
      if (this.mode === 'native') await this.updateStatusMessage();
      return;
    }
    if (!this.ts) return;
    const blocks: Block[] = [];
    const body = sanitizeOutbound(this.text.trim());
    if (body) blocks.push(markdown(`${splitMarkdown(body)[0]} ▍`));
    const tl = this.timelineText();
    blocks.push(context(tl || `⏳ ${this.status}`));
    blocks.push(stopActions(this.o.turnId));
    await this.web.chat.update({ channel: this.o.channel, ts: this.ts, text: body.slice(0, 3000) || this.status, blocks: blocks as never });
  }

  /**
   * Take the part of the pending native text that is safe to send now. An unfinished `<!…` or a
   * trailing `@word` is held back until the next flush, so a mass mention split across two chunks
   * can't slip past the sanitizer.
   */
  private takeNative(final: boolean): string {
    let cut = this.pendingNative.length;
    if (!final) {
      const lt = this.pendingNative.lastIndexOf('<');
      if (lt >= 0 && this.pendingNative.indexOf('>', lt) === -1 && cut - lt < 300) cut = lt;
      const at = /@[A-Za-z]*$/.exec(this.pendingNative.slice(0, cut));
      if (at) cut = at.index;
    }
    const out = this.pendingNative.slice(0, cut);
    this.pendingNative = this.pendingNative.slice(cut);
    return out ? sanitizeOutbound(out) : '';
  }

  private async appendNative(chunk: string): Promise<void> {
    if (!chunk) return;
    if (!this.streamer) {
      this.streamer = (this.web as unknown as { chatStream(a: Record<string, unknown>): SlackResponder['streamer'] }).chatStream({
        channel: this.o.channel,
        thread_ts: this.o.threadTs,
        recipient_team_id: this.o.teamId ?? undefined,
        recipient_user_id: this.o.userId,
        buffer_size: 128,
      });
    }
    const res = (await this.streamer!.append({ markdown_text: chunk })) as { ts?: string } | null;
    if (res?.ts && !this.streamTs) this.streamTs = res.ts;
  }

  private async flushNative(): Promise<void> {
    if (!this.pendingNative) return;
    try {
      await this.appendNative(this.takeNative(false));
    } catch (error) {
      log.warn(`Native streaming failed (${errMsg(error)}); switching to message updates`);
      await this.fallBackToUpdates();
    }
  }

  /** Leave native mode without losing text or posting the answer twice. */
  private async fallBackToUpdates(): Promise<void> {
    const streamer = this.streamer;
    this.streamer = null;
    this.mode = 'update';
    this.pendingNative = '';
    await streamer?.stop().catch(() => undefined);
    await this.deleteStatusMessage();
    if (this.streamTs) {
      this.ts = this.streamTs; // keep editing the partially streamed message
      try {
        await this.flush();
        return;
      } catch {
        await this.web.chat.delete({ channel: this.o.channel, ts: this.streamTs }).catch(() => undefined);
        this.ts = null;
      }
    }
    await this.postPlaceholder();
  }

  private async updateStatusMessage(): Promise<void> {
    if (this.o.setStatus) return; // assistant status line covers it
    const tl = this.timelineText();
    if (!tl) return;
    const blocks = [context(tl)];
    if (!this.statusTs) {
      const res = await this.web.chat.postMessage({ channel: this.o.channel, thread_ts: this.o.threadTs, text: this.status, blocks: blocks as never });
      this.statusTs = res.ts ?? null;
    } else {
      await this.web.chat.update({ channel: this.o.channel, ts: this.statusTs, text: this.status, blocks: blocks as never });
    }
  }

  private async deleteStatusMessage(): Promise<void> {
    if (!this.statusTs) return;
    await this.web.chat.delete({ channel: this.o.channel, ts: this.statusTs }).catch(() => undefined);
    this.statusTs = null;
  }

  private async postPlaceholder(): Promise<void> {
    const body = sanitizeOutbound(this.text.trim());
    const res = await this.web.chat.postMessage({
      channel: this.o.channel,
      thread_ts: this.o.threadTs,
      text: body.slice(0, 3000) || 'Thinking…',
      blocks: [...(body ? [markdown(body)] : []), context(`⏳ ${this.status}`), stopActions(this.o.turnId)] as never,
      unfurl_links: false,
    });
    this.ts = res.ts ?? null;
  }

  private async setStatus(status: string): Promise<void> {
    if (!this.o.setStatus) return;
    try {
      await this.o.setStatus(status.slice(0, 120));
    } catch {
      /* not an assistant thread */
    }
  }

  private timelineText(): string {
    const icon = (s: TimelineItem['state']) => (s === 'ok' ? '✅' : s === 'error' ? '⚠️' : s === 'waiting' ? '✋' : '⏳');
    return this.timeline
      .slice(-5)
      .map((t) => `${icon(t.state)} ${t.label}${t.ms !== undefined ? ` _${(t.ms / 1000).toFixed(1)}s_` : ''}`)
      .join('\n');
  }

  async finish(result: RunResult): Promise<void> {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    await this.enqueue(async () => {
      this.closed = true;
      const extras: Block[] = [];
      const sources = sourcesLine(result.citations);
      extras.push(context(...[sources, footerLine(result)].filter(Boolean)));
      extras.push(feedbackActions(result.runId));

      const errorNote =
        result.status === 'ok'
          ? ''
          : result.status === 'aborted'
            ? `⏹ ${result.error ?? 'Stopped.'}`
            : result.errorKind === 'budget'
              ? `💸 ${result.error}`
              : `⚠️ Sorry — something went wrong: ${result.error ?? 'unknown error'}`;
      const finalText = sanitizeOutbound(
        (result.status === 'ok' ? result.text.trim() : [this.text.trim(), errorNote].filter(Boolean).join('\n\n')) || '…',
      );

      if (this.mode === 'native' && this.streamer) {
        try {
          await this.appendNative(this.takeNative(true));
          if (errorNote) await this.appendNative(`\n\n${errorNote}`);
          await this.streamer.stop({ blocks: extras });
          await this.deleteStatusMessage();
          await this.setStatus('');
          return;
        } catch (error) {
          log.warn(`stopStream failed (${errMsg(error)}); finishing with a message edit`);
          this.ts = this.streamTs; // edit the streamed message rather than posting a duplicate
        }
      }
      await this.deleteStatusMessage();
      await this.setStatus('');

      const parts = splitMarkdown(finalText);
      const first: Block[] = [markdown(parts[0]!), ...(parts.length === 1 ? extras : [])];
      let delivered = false;
      if (this.ts) {
        try {
          await this.web.chat.update({ channel: this.o.channel, ts: this.ts, text: parts[0]!.slice(0, 3000), blocks: first as never });
          delivered = true;
        } catch (error) {
          // e.g. the placeholder was deleted, or rate-limit retries ran out: never drop the answer
          log.warn(`Final update failed (${errMsg(error)}); posting the answer as a new message`);
          await this.web.chat.delete({ channel: this.o.channel, ts: this.ts }).catch(() => undefined);
        }
      }
      if (!delivered) {
        const res = await this.web.chat.postMessage({ channel: this.o.channel, thread_ts: this.o.threadTs, text: parts[0]!.slice(0, 3000), blocks: first as never, unfurl_links: false });
        this.ts = res.ts ?? null;
      }
      for (let i = 1; i < parts.length; i++) {
        const blocks: Block[] = [markdown(parts[i]!), ...(i === parts.length - 1 ? extras : [])];
        await this.web.chat.postMessage({ channel: this.o.channel, thread_ts: this.o.threadTs ?? this.ts ?? undefined, text: parts[i]!.slice(0, 3000), blocks: blocks as never, unfurl_links: false });
      }
    }).catch((error) => log.warn(`Could not render the final answer: ${errMsg(error)}`));
  }
}

function lowerFirst(s: string): string {
  return s ? s[0]!.toLowerCase() + s.slice(1) : s;
}
