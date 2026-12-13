/**
 * The agent loop.
 *
 *   recall memories + core blocks + skills index + history (auto-compacted)
 *        ↓
 *   ┌─► LLM (streaming) ── text ──► UI
 *   │      │ tool calls (possibly several, run in parallel)
 *   │      ▼
 *   │   validate → policy (read-only?) → approval (human-in-the-loop) → execute with timeout
 *   │      │ results (untrusted output fenced, truncated, cited)
 *   └──────┘   … until the model answers, or limits hit (steps / time / repeated calls)
 *        ↓
 *   persist turn → background memory formation → trace
 */
import { config } from '../config/index.js';
import { getLLM } from '../llm/client.js';
import { truncateMiddle } from '../llm/tokens.js';
import type { ChatMessage, LLM, ToolCall } from '../llm/types.js';
import { createLogger, errMsg } from '../logger.js';
import { getBlock } from '../memory/blocks.js';
import { scheduleExtraction } from '../memory/extractor.js';
import { isIncognito } from '../memory/prefs.js';
import { markAccessed, searchMemories, type ScoredMemory } from '../memory/store.js';
import { endRun, startRun, traceEvent } from '../observability/tracer.js';
import { BudgetExceededError, checkBudget, currentScope, formatUsd, runCost, setScopeRunId, withUsageScope, type Purpose } from '../observability/usage.js';
import { skillsIndex } from '../skills/index.js';
import { defineTool, needsApproval, registry, type ApprovalRequest, type Tool, type ToolContext } from '../tools/registry.js';
import { recentlyUsedTools, selectTools } from '../tools/select.js';
import { z } from 'zod';
import type { AgentEvent, Citation, EventSink } from './events.js';
import { buildSystemPrompt, wrapUntrusted, wrapUserMessage, type Identity } from './prompt.js';
import { appendMessage, getOrCreateSession, loadHistory } from './session.js';

const log = createLogger('agent');

export interface RunOptions {
  input: string;
  identity: Identity;
  /** Conversation to continue; null = stateless run (routines, sub-agents, ambient). */
  sessionId: string | null;
  llm?: LLM;
  model?: string;
  readOnly?: boolean;
  depth?: number;
  parentRunId?: string;
  trigger?: string;
  maxSteps?: number;
  timeoutMs?: number;
  extraInstructions?: string;
  toolFilter?: (tool: Tool<any>) => boolean;
  onEvent?: EventSink;
  /** Ask a human. The signal fires if the run is stopped/timed out: expire the request then. */
  approve?: (tool: string, request: ApprovalRequest, signal: AbortSignal) => Promise<boolean>;
  signal?: AbortSignal;
  /** Permalink to the triggering message (stored as memory provenance). */
  sourceUrl?: string;
  /** Skip automatic memory recall (e.g. very cheap runs). */
  skipRecall?: boolean;
  /** Images to show the model (vision). */
  images?: { mime: string; base64: string }[];
}

export interface RunResult {
  runId: string;
  text: string;
  status: 'ok' | 'error' | 'aborted';
  citations: Citation[];
  toolsUsed: string[];
  memoriesUsed: number;
  steps: number;
  usage: { promptTokens: number; completionTokens: number };
  /** Spend for this run and its sub-agents, in US dollars (CreateAI-reported or estimated). */
  costUsd: number;
  durationMs: number;
  error?: string;
  /** Set when the run was stopped (or never started) because a budget was reached. */
  errorKind?: 'budget';
}

const REPEAT_LIMIT = 3;

/** Runs the agent inside a usage scope, so every model call it makes is attributed and budgeted. */
export function runAgent(opts: RunOptions): Promise<RunResult> {
  const id = opts.identity;
  const purpose: Purpose = opts.depth ? 'subagent' : id.surface === 'routine' ? 'routine' : opts.trigger === 'eval' ? 'eval' : 'chat';
  return withUsageScope(
    { purpose, userId: id.userId, channelId: id.isDM ? null : id.channelId, runId: null, exempt: id.isAdmin || id.surface === 'cli' },
    () => runAgentInScope(opts),
  );
}

async function runAgentInScope(opts: RunOptions): Promise<RunResult> {
  const started = Date.now();
  const llm = opts.llm ?? getLLM();
  const model = opts.model ?? (opts.depth ? config.llm.fastModel : config.llm.agentModel);
  const depth = opts.depth ?? 0;
  const identity = opts.identity;
  const emit: EventSink = (e: AgentEvent) => {
    try {
      opts.onEvent?.(e);
    } catch (error) {
      log.debug(`event sink error: ${errMsg(error)}`);
    }
  };

  const controller = new AbortController();
  const signals = [controller.signal, AbortSignal.timeout(opts.timeoutMs ?? config.agent.timeoutMs)];
  if (opts.signal) signals.push(opts.signal);
  const signal = AbortSignal.any(signals);

  const runId = startRun({
    parentId: opts.parentRunId,
    sessionId: opts.sessionId,
    userId: identity.userId,
    channelId: identity.channelId,
    trigger: opts.trigger ?? identity.surface,
    model,
    input: opts.input,
  });
  setScopeRunId(runId);

  const citations: Citation[] = [];
  const memoriesUsed = new Set<string>();
  const toolsUsed: string[] = [];
  const usage = { promptTokens: 0, completionTokens: 0 };
  let steps = 0;
  let toolCallCount = 0;
  const incognito = isIncognito(identity.userId);

  if (depth === 0) {
    const budget = checkBudget(currentScope(), 'start');
    if (!budget.ok) {
      traceEvent(runId, { kind: 'info', name: 'budget', detail: budget.message });
      endRun(runId, { status: 'error', steps: 0, toolCalls: 0, promptTokens: 0, completionTokens: 0, memoriesUsed: 0, error: budget.message });
      return { runId, text: '', status: 'error', citations, toolsUsed, memoriesUsed: 0, steps: 0, usage, costUsd: 0, durationMs: Date.now() - started, error: budget.message, errorKind: 'budget' };
    }
  }

  try {
    // ---------- context ----------
    const viewer = { userId: identity.userId, channelId: identity.isDM ? null : identity.channelId };
    let recalled: ScoredMemory[] = [];
    if (config.features.memory && !opts.skipRecall) {
      try {
        // In shared channels others read the reply: only recall *how* this person likes things, not personal facts.
        const shared = !identity.isDM && identity.surface !== 'cli';
        recalled = await searchMemories(opts.input, viewer, { k: 8, minScore: 0.32, userKinds: shared ? ['preference', 'procedure'] : undefined });
        if (recalled.length) {
          recalled.forEach((m) => memoriesUsed.add(m.id));
          markAccessed(recalled.map((m) => m.id));
          emit({ type: 'memory', action: 'recalled', count: recalled.length });
          traceEvent(runId, { kind: 'memory', name: 'recall', detail: recalled.map((m) => `${m.id}: ${m.content.slice(0, 80)}`) });
        }
      } catch (error) {
        log.warn(`Memory recall failed: ${errMsg(error)}`);
      }
    }

    const session = opts.sessionId ? getOrCreateSession(opts.sessionId, { userId: identity.userId, channelId: identity.channelId, threadTs: identity.threadTs }) : null;
    const history = session
      ? await loadHistory(session, Math.floor(config.agent.contextTokenBudget * 0.6), { userName: identity.userName, channelName: identity.channelName, isDM: identity.isDM, isPrivateChannel: identity.isPrivateChannel })
      : { summary: null, messages: [] as ChatMessage[] };

    // ---------- tools ----------
    const activated = new Set<string>();
    const ctx: ToolContext = {
      runId,
      sessionId: opts.sessionId ?? `ephemeral:${runId}`,
      userId: identity.userId,
      userName: identity.userName,
      channelId: identity.channelId,
      channelName: identity.channelName,
      threadTs: identity.threadTs,
      teamId: identity.teamId,
      timezone: identity.timezone,
      surface: identity.surface,
      readOnly: Boolean(opts.readOnly),
      depth,
      isAdmin: identity.isAdmin,
      incognito,
      llm,
      signal,
      emit,
      approve: (tool, request) => (opts.approve ? opts.approve(tool, request, signal) : Promise.resolve(false)),
      activateTools: (names) => names.forEach((n) => activated.add(n)),
      cite: (c) => {
        if (!citations.some((x) => x.url === c.url && x.title === c.title)) citations.push(c);
      },
      memoriesUsed,
    };

    const usable = registry.usable(ctx, (t) => (opts.toolFilter?.(t) ?? true) && !(t.name === 'delegate' && depth > 0));
    const shouldDefer = usable.length > config.agent.toolSearchThreshold;
    const core = usable.filter((t) => !shouldDefer || !t.deferred);
    const deferred = shouldDefer ? usable.filter((t) => t.deferred) : [];
    const searchTool = deferred.length ? makeSearchTool(deferred) : null;
    const activeTools = (): Tool<any>[] => [
      ...core,
      ...(searchTool ? [searchTool] : []),
      ...deferred.filter((t) => activated.has(t.name)),
    ];
    // Load the deferred tools this message is likely to need (see tools/select.ts).
    const preloaded = selectTools(deferred, opts.input, recentlyUsedTools(history.messages, deferred));
    for (const t of preloaded) activated.add(t.name);
    if (deferred.length) {
      traceEvent(runId, { kind: 'info', name: 'tools', detail: `${core.length} core + ${preloaded.length} loaded for this message (${preloaded.map((t) => t.name).join(', ') || 'none'}); ${deferred.length - preloaded.length} on demand` });
    }

    const deferredToolsets = summarizeToolsets(deferred.filter((t) => !activated.has(t.name)));
    const system = buildSystemPrompt({
      identity,
      persona: getBlock('persona', {}),
      humanBlock: getBlock('human', { userId: identity.userId }),
      channelBlock: identity.channelId && !identity.isDM ? getBlock('channel', { channelId: identity.channelId }) : '',
      memories: recalled,
      skillsIndex: usable.some((t) => t.name === 'use_skill') ? skillsIndex() : '',
      deferredToolsets,
      sessionSummary: history.summary,
      readOnly: Boolean(opts.readOnly),
      canDelegate: usable.some((t) => t.name === 'delegate'),
      incognito,
      extraInstructions: opts.extraInstructions,
    });

    const userContent = !identity.isDM && identity.surface === 'slack' ? wrapUserMessage(opts.input, identity) : opts.input;
    const userMessage: ChatMessage = opts.images?.length
      ? {
          role: 'user',
          content: [
            { type: 'text', text: userContent },
            ...opts.images.map((img) => ({ type: 'image_url' as const, image_url: { url: `data:${img.mime};base64,${img.base64}` } })),
          ],
        }
      : { role: 'user', content: userContent };
    const messages: ChatMessage[] = [{ role: 'system', content: system }, ...history.messages, userMessage];

    // ---------- loop ----------
    const maxSteps = opts.maxSteps ?? (depth > 0 ? config.agent.subagentMaxSteps : config.agent.maxSteps);
    const callCounts = new Map<string, number>();
    const digest: string[] = [];
    let finalText = '';

    for (; steps < maxSteps; ) {
      if (signal.aborted) throw signal.reason ?? new Error('aborted');
      steps++;
      const tools = activeTools();
      const stepStart = Date.now();
      let streamedAny = false;
      const res = await llm.chat({
        model,
        messages,
        tools: tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })),
        signal,
        onText: (delta) => {
          streamedAny = true;
          emit({ type: 'text', delta });
        },
      });
      usage.promptTokens += res.usage.promptTokens;
      usage.completionTokens += res.usage.completionTokens;
      traceEvent(runId, {
        kind: 'llm',
        name: `${model} step ${steps}`,
        durationMs: Date.now() - stepStart,
        tokens: res.usage.promptTokens + res.usage.completionTokens,
        detail: `${res.usage.costUsd !== undefined ? `${formatUsd(res.usage.costUsd)} · ` : ''}${res.toolCalls.length ? `tool calls: ${res.toolCalls.map((c) => c.name).join(', ')}` : res.text.slice(0, 300)}`,
      });

      if (res.toolCalls.length === 0) {
        finalText = res.text;
        break;
      }

      if (streamedAny) emit({ type: 'text', delta: '\n\n' });
      emit({ type: 'step', step: steps, toolCalls: res.toolCalls.length });
      messages.push({
        role: 'assistant',
        content: res.text || null,
        tool_calls: res.toolCalls.map((c) => ({ id: c.id, type: 'function' as const, function: { name: c.name, arguments: c.arguments } })),
      });

      const results = await Promise.all(
        res.toolCalls.map((call) => executeToolCall(call, ctx, { tools: activeTools(), deferred, activated, callCounts })),
      );
      for (const [i, call] of res.toolCalls.entries()) {
        toolCallCount++;
        toolsUsed.push(call.name);
        messages.push({ role: 'tool', tool_call_id: call.id, content: results[i]!.content });
        digest.push(`${call.name}(${shortArgs(call.arguments)}) → ${results[i]!.content.replace(/\s+/g, ' ').slice(0, 280)}`);
      }
    }

    if (!finalText.trim()) {
      // Out of steps (or the model returned only tool calls): ask for a best-effort answer without tools.
      messages.push({
        role: 'user',
        content: `[system] You've reached the step limit for this request. Without calling more tools, give the best answer you can from what you found, and say clearly what is still unknown.`,
      });
      // toolChoice 'none': the client drops the tools and flattens tool turns to text, since
      // Bedrock-backed models reject tool history sent without tool definitions.
      const specs = activeTools().map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));
      const finalCall = (toolChoice: 'none' | 'auto') =>
        llm.chat({ model, messages, tools: specs.length ? specs : undefined, toolChoice, signal, onText: (delta) => emit({ type: 'text', delta }) });
      const res = await finalCall('none').catch((error) => {
        if (signal.aborted) throw error;
        log.warn(`tool_choice "none" rejected (${errMsg(error)}); retrying with "auto" and ignoring tool calls`);
        return finalCall('auto');
      });
      usage.promptTokens += res.usage.promptTokens;
      usage.completionTokens += res.usage.completionTokens;
      finalText = res.text.trim() || "I wasn't able to finish that. Could you narrow the request down a bit?";
    }

    // ---------- persist ----------
    if (session && !incognito) {
      appendMessage(session.id, 'user', opts.images?.length ? `${userContent}\n[${opts.images.length} image(s) attached]` : userContent, identity.userId, runId);
      const stored = digest.length
        ? `${finalText}\n\n[internal notes — tools used this turn: ${truncateMiddle(digest.join(' | '), 1500)}]`
        : finalText;
      appendMessage(session.id, 'assistant', stored, null, runId);
    }
    if (session && config.features.memory && !incognito && depth === 0 && identity.surface !== 'routine') {
      scheduleExtraction({
        sessionId: session.id,
        userId: identity.userId,
        userName: identity.userName,
        channelId: identity.isDM ? null : identity.channelId,
        channelName: identity.channelName,
        isDM: identity.isDM || identity.surface === 'cli',
        isPrivateChannel: identity.isPrivateChannel,
        exchanges: [{ user: opts.input, assistant: finalText }],
        sourceUrl: opts.sourceUrl,
      });
    }

    endRun(runId, { status: 'ok', output: finalText, steps, toolCalls: toolCallCount, ...usage, memoriesUsed: memoriesUsed.size });
    return { runId, text: finalText, status: 'ok', citations, toolsUsed, memoriesUsed: memoriesUsed.size, steps, usage, costUsd: runCost(runId), durationMs: Date.now() - started };
  } catch (error) {
    const aborted = signal.aborted;
    const message = aborted ? (opts.signal?.aborted ? 'Stopped by user.' : 'Timed out.') : errMsg(error);
    log.error(`Run ${runId} failed: ${message}`);
    traceEvent(runId, { kind: 'error', name: aborted ? 'aborted' : 'error', error: message });
    endRun(runId, { status: aborted ? 'aborted' : 'error', steps, toolCalls: toolCallCount, ...usage, memoriesUsed: memoriesUsed.size, error: message });
    return {
      runId,
      text: '',
      status: aborted ? 'aborted' : 'error',
      citations,
      toolsUsed,
      memoriesUsed: memoriesUsed.size,
      steps,
      usage,
      costUsd: runCost(runId),
      durationMs: Date.now() - started,
      error: message,
      ...(error instanceof BudgetExceededError ? { errorKind: 'budget' as const } : {}),
    };
  }
}

interface ExecState {
  tools: Tool<any>[];
  deferred: Tool<any>[];
  activated: Set<string>;
  callCounts: Map<string, number>;
}

/** Validate → policy → approval → execute → fence/truncate. Never throws: errors go back to the model. */
export async function executeToolCall(call: ToolCall, ctx: ToolContext, state: ExecState): Promise<{ ok: boolean; content: string }> {
  const started = Date.now();
  let tool = state.tools.find((t) => t.name === call.name);
  if (!tool) {
    // Lenient: the model may call a deferred tool it saw in search results earlier.
    tool = state.deferred.find((t) => t.name === call.name);
    if (tool) state.activated.add(tool.name);
  }
  if (!tool) return fail(`Unknown tool "${call.name}". Use only the tools provided${state.deferred.length ? ' (or find more with search_tools)' : ''}.`);

  let raw: unknown;
  try {
    raw = JSON.parse(call.arguments || '{}');
  } catch {
    return fail(`Arguments for ${call.name} were not valid JSON. Retry with a valid JSON object.`);
  }
  const parsed = tool.validate(raw);
  if (!parsed.ok) return fail(`Invalid arguments for ${call.name}: ${parsed.error}. Fix them and retry.`);
  const args = parsed.value as Record<string, unknown>;

  const signature = `${call.name}:${JSON.stringify(args)}`;
  const count = (state.callCounts.get(signature) ?? 0) + 1;
  state.callCounts.set(signature, count);
  if (count > REPEAT_LIMIT) return fail(`You already called ${call.name} with these exact arguments ${count - 1} times. Use the earlier result or try something different.`);

  if (ctx.readOnly && tool.risk !== 'read') return fail(`${call.name} is not available in read-only mode.`);

  const label = tool.label?.(args) ?? `Using ${call.name}`;
  ctx.emit({ type: 'tool_start', id: call.id, name: call.name, label, args });

  const approval = needsApproval(tool, args, ctx, config.security.approvalMode);
  if (approval) {
    ctx.emit({ type: 'approval', tool: call.name, status: 'requested' });
    // Race the human against Stop / timeout so a late "Approve" can never fire a write after the run ended.
    const approved = await new Promise<boolean>((resolve, reject) => {
      if (ctx.signal.aborted) return reject(ctx.signal.reason ?? new Error('aborted'));
      const onAbort = () => reject(ctx.signal.reason ?? new Error('aborted'));
      ctx.signal.addEventListener('abort', onAbort, { once: true });
      ctx
        .approve(call.name, approval)
        .catch(() => false)
        .then((v) => {
          ctx.signal.removeEventListener('abort', onAbort);
          resolve(v);
        });
    });
    ctx.emit({ type: 'approval', tool: call.name, status: approved ? 'approved' : 'denied' });
    traceEvent(ctx.runId, { kind: 'approval', name: call.name, detail: { ...approval, approved } });
    if (!approved) {
      ctx.emit({ type: 'tool_end', id: call.id, name: call.name, ok: false, durationMs: Date.now() - started, summary: 'denied' });
      return { ok: false, content: `The user DENIED this action (${approval.title}). Do not retry it. Tell them what you would have done, or ask how they'd like to proceed.` };
    }
  }

  try {
    const timeoutMs = tool.timeoutMs ?? 60_000;
    ctx.signal.throwIfAborted();
    const output = await withTimeout(tool.run(args, ctx), timeoutMs, ctx.signal, call.name);
    const isObj = typeof output === 'object';
    let text = isObj ? output.text : output;
    if (isObj) output.citations?.forEach((c) => ctx.cite(c));
    text = truncateMiddle(text || '(no output)', config.agent.toolResultMaxChars);
    if (isObj && output.untrusted) text = wrapUntrusted(`tool:${call.name}`, text);
    const duration = Date.now() - started;
    ctx.emit({ type: 'tool_end', id: call.id, name: call.name, ok: true, durationMs: duration, summary: text.replace(/\s+/g, ' ').slice(0, 140) });
    traceEvent(ctx.runId, { kind: 'tool', name: call.name, durationMs: duration, detail: { args, result: text.slice(0, 600) } });
    return { ok: true, content: text };
  } catch (error) {
    const duration = Date.now() - started;
    const message = errMsg(error);
    ctx.emit({ type: 'tool_end', id: call.id, name: call.name, ok: false, durationMs: duration, summary: message });
    traceEvent(ctx.runId, { kind: 'tool', name: call.name, durationMs: duration, error: message, detail: { args } });
    if (ctx.signal.aborted) throw error;
    return { ok: false, content: `ERROR from ${call.name}: ${message}` };
  }

  function fail(content: string) {
    traceEvent(ctx.runId, { kind: 'tool', name: call.name, error: content });
    return { ok: false, content: `ERROR: ${content}` };
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, signal: AbortSignal, name: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      promise.catch(() => undefined);
      return reject(signal.reason ?? new Error('aborted'));
    }
    const timer = setTimeout(() => reject(new Error(`${name} timed out after ${Math.round(ms / 1000)}s`)), ms);
    const onAbort = () => reject(signal.reason ?? new Error('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

function shortArgs(json: string): string {
  return json.replace(/\s+/g, ' ').slice(0, 120);
}

function summarizeToolsets(tools: Tool<any>[]): { category: string; count: number; names: string[] }[] {
  const groups = new Map<string, string[]>();
  for (const t of tools) groups.set(t.category, [...(groups.get(t.category) ?? []), t.name]);
  return [...groups.entries()].map(([category, names]) => ({ category, count: names.length, names })).sort((a, b) => b.count - a.count);
}

/** The `search_tools` meta-tool: BM25 over deferred tools; matches become callable immediately. */
function makeSearchTool(deferred: Tool<any>[]): Tool<{ query: string; limit?: number }> {
  return defineTool({
    name: 'search_tools',
    description:
      'Find and load additional tools (e.g. GitHub, Notion, Jira, calendar, workspace admin). Describe the capability you need; matching tools become available for the rest of this conversation turn.',
    input: z.object({
      query: z.string().describe('What you want to do, e.g. "create a github issue" or "search notion pages"'),
      limit: z.number().int().min(1).max(15).optional().describe('Max tools to load (default 8)'),
    }),
    risk: 'read',
    category: 'meta',
    label: (a) => `Looking for tools: ${a.query}`,
    async run(args, ctx) {
      const found = registry.search(deferred, args.query, args.limit ?? 8);
      if (!found.length) {
        const categories = [...new Set(deferred.map((t) => t.category))].join(', ');
        return `No tools matched "${args.query}". Available toolsets: ${categories}. Try different wording.`;
      }
      ctx.activateTools(found.map((t) => t.name));
      return `Loaded ${found.length} tool(s) — you can call them now:\n${found.map((t) => `- ${t.name} [${t.risk}]: ${t.description.slice(0, 200)}`).join('\n')}`;
    },
  });
}
