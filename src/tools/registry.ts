/**
 * Tool registry.
 *
 * Every capability the agent has — built-in Slack/memory/knowledge tools, MCP tools,
 * sub-agents — is a `Tool` with:
 *   - a JSON Schema for the model and runtime validation of its arguments,
 *   - a risk level (read / write / destructive) that drives the approval policy,
 *   - an optional `approval()` hook that describes what will happen, for the
 *     human-in-the-loop "Approve / Deny" card,
 *   - `deferred` — deferred tools are not sent to the model unless the message calls for them
 *     (`triggers`, keyword ranking, or use in the previous turn) or the model finds them with
 *     `search_tools`. Tool definitions are most of a call's input tokens, so this is the main
 *     cost lever (CreateAI has no prompt caching).
 */
import { z } from 'zod';
import type { Citation, EventSink } from '../agent/events.js';
import type { LLM } from '../llm/types.js';
import { BM25 } from './bm25.js';

export type Risk = 'read' | 'write' | 'destructive';
export type Surface = 'slack' | 'cli' | 'routine' | 'subagent' | 'ambient';

export interface ApprovalRequest {
  /** One-line summary, e.g. "Post a message in #general". */
  title: string;
  /** Exactly what will be sent/changed. */
  detail: string;
}

export interface ToolContext {
  runId: string;
  sessionId: string;
  userId: string;
  userName: string;
  channelId: string | null;
  channelName: string | null;
  threadTs: string | null;
  teamId: string | null;
  timezone: string;
  surface: Surface;
  /** Read-only runs (routines, sub-agents, ambient) may only use `read` tools. */
  readOnly: boolean;
  depth: number;
  isAdmin: boolean;
  incognito: boolean;
  llm: LLM;
  signal: AbortSignal;
  emit: EventSink;
  approve(tool: string, request: ApprovalRequest): Promise<boolean>;
  /** Make deferred tools available for the rest of this run (used by search_tools). */
  activateTools(names: string[]): void;
  /** Citations collected during the run (rendered as "Sources" under the answer). */
  cite(citation: Citation): void;
  /** Ids of long-term memories that informed this run. */
  memoriesUsed: Set<string>;
}

export type ToolOutput = string | { text: string; citations?: Citation[]; untrusted?: boolean };

export interface Tool<A = Record<string, unknown>> {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  risk: Risk;
  category: string;
  source: 'builtin' | 'mcp';
  deferred?: boolean;
  /** For deferred tools: a message matching this pattern loads the tool up front. */
  triggers?: RegExp;
  timeoutMs?: number;
  /** Short present-tense label for the UI, e.g. "Searching Slack history". */
  label?: (args: A) => string;
  validate(raw: unknown): { ok: true; value: A } | { ok: false; error: string };
  /** Return an approval request when this specific call needs a human OK; null when it doesn't. */
  approval?: (args: A, ctx: ToolContext) => ApprovalRequest | null;
  /** Hide the tool for this context (e.g. admin-only tools, CLI-incompatible tools). */
  enabled?: (ctx: ToolContext) => boolean;
  run(args: A, ctx: ToolContext): Promise<ToolOutput>;
}

type AnyTool = Tool<any>;

/** Define a tool with a zod input schema (validated + converted to JSON Schema automatically). */
export function defineTool<S extends z.ZodObject>(def: {
  name: string;
  description: string;
  input: S;
  risk: Risk;
  category: string;
  deferred?: boolean;
  triggers?: RegExp;
  timeoutMs?: number;
  label?: (args: z.infer<S>) => string;
  approval?: (args: z.infer<S>, ctx: ToolContext) => ApprovalRequest | null;
  enabled?: (ctx: ToolContext) => boolean;
  run: (args: z.infer<S>, ctx: ToolContext) => Promise<ToolOutput>;
}): Tool<z.infer<S>> {
  const schema = z.toJSONSchema(def.input, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;
  delete schema.$schema;
  return {
    name: def.name,
    description: def.description,
    parameters: schema,
    risk: def.risk,
    category: def.category,
    source: 'builtin',
    deferred: def.deferred,
    triggers: def.triggers,
    timeoutMs: def.timeoutMs,
    label: def.label,
    approval: def.approval,
    enabled: def.enabled,
    validate(raw) {
      const parsed = def.input.safeParse(raw ?? {});
      if (parsed.success) return { ok: true, value: parsed.data };
      return { ok: false, error: parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ') };
    },
    run: def.run,
  };
}

/** Light validation for tools that only have a JSON Schema (MCP): required keys + top-level types. */
export function validateAgainstJsonSchema(schema: Record<string, unknown>, raw: unknown): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'arguments must be a JSON object' };
  const value = raw as Record<string, unknown>;
  const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
  const missing = required.filter((k) => value[k] === undefined || value[k] === null);
  if (missing.length) return { ok: false, error: `missing required field(s): ${missing.join(', ')}` };
  const props = (schema.properties ?? {}) as Record<string, { type?: string | string[] }>;
  for (const [key, v] of Object.entries(value)) {
    const expected = props[key]?.type;
    if (!expected || v === null) continue;
    const types = Array.isArray(expected) ? expected : [expected];
    const actual = Array.isArray(v) ? 'array' : typeof v === 'number' && Number.isInteger(v) ? 'integer' : typeof v;
    const ok = types.some((t) => t === actual || (t === 'number' && actual === 'integer'));
    if (!ok) return { ok: false, error: `field "${key}" should be ${types.join('|')}, got ${actual}` };
  }
  return { ok: true, value };
}

export class ToolRegistry {
  private tools = new Map<string, AnyTool>();

  register(tool: AnyTool): void {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(tool.name)) throw new Error(`Invalid tool name: ${tool.name}`);
    this.tools.set(tool.name, tool);
  }

  registerAll(tools: AnyTool[]): void {
    for (const t of tools) this.register(t);
  }

  unregisterWhere(predicate: (tool: AnyTool) => boolean): void {
    for (const [name, tool] of this.tools) if (predicate(tool)) this.tools.delete(name);
  }

  get(name: string): AnyTool | undefined {
    return this.tools.get(name);
  }

  list(): AnyTool[] {
    return [...this.tools.values()];
  }

  /** Tools usable in this context (risk + enabled filters), before deferral. */
  usable(ctx: ToolContext, filter?: (tool: AnyTool) => boolean): AnyTool[] {
    return this.list().filter((t) => (!ctx.readOnly || t.risk === 'read') && (t.enabled?.(ctx) ?? true) && (filter?.(t) ?? true));
  }

  /** BM25 over name, category and description. */
  search(candidates: AnyTool[], query: string, k = 8): AnyTool[] {
    const index = new BM25(candidates, (t) => `${t.name.replace(/[_-]+/g, ' ')} ${t.category} ${t.description}`);
    return index.search(query, k).map((r) => r.item);
  }
}

export const registry = new ToolRegistry();

/** Should this call be confirmed by a human? Combines APPROVAL_MODE with the tool's own hook. */
export function needsApproval(tool: AnyTool, args: unknown, ctx: ToolContext, mode: 'smart' | 'always' | 'never'): ApprovalRequest | null {
  if (tool.risk === 'read' || mode === 'never') return null;
  const own = tool.approval?.(args, ctx) ?? null;
  if (mode === 'always' || tool.risk === 'destructive') {
    return own ?? { title: `Run ${tool.name}`, detail: '```' + JSON.stringify(args, null, 2).slice(0, 1500) + '```' };
  }
  return own; // smart: the tool decides (e.g. messaging yourself needs no approval)
}
