/**
 * MCP client manager (official @modelcontextprotocol/sdk).
 *
 * - stdio, Streamable HTTP and SSE transports
 * - tools are registered as `<server>__<tool>` with risk derived from MCP tool annotations
 *   (readOnlyHint / destructiveHint), falling back to verb heuristics; write tools ask for approval
 * - deferred by default: they're discovered through `search_tools`, keeping prompts lean
 * - live refresh on `notifications/tools/list_changed`, automatic reconnect on failure
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { createLogger, errMsg } from '../logger.js';
import { registry, validateAgainstJsonSchema, type Risk, type Tool } from '../tools/registry.js';
import { loadMCPConfig, type MCPServerConfig } from './config.js';

const log = createLogger('mcp');

interface RemoteTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; title?: string };
}

interface Connection {
  config: MCPServerConfig;
  client: Client | null;
  tools: RemoteTool[];
  status: 'connected' | 'error' | 'connecting';
  error?: string;
}

const connections = new Map<string, Connection>();

export function classifyRisk(tool: RemoteTool): Risk {
  if (tool.annotations?.readOnlyHint === true) return 'read';
  if (tool.annotations?.destructiveHint === true) return 'destructive';
  const n = tool.name.toLowerCase().replace(/-/g, '_');
  if (/(^|_)(delete|remove|drop|destroy|revoke|purge|force|wipe|merge)(_|$)/.test(n)) return 'destructive';
  if (/(^|_)(create|update|add|post|send|write|edit|set|push|comment|close|reopen|assign|move|upload|fork|invite|patch|put|insert|publish|transition|lock|archive|append|replace|rename|star|react)(_|$)/.test(n)) return 'write';
  if (/(^|_)(get|list|search|read|fetch|find|query|view|show|describe|retrieve|lookup|count|check|status|download|export)(_|$)/.test(n)) return 'read';
  return 'write';
}

function toolName(server: string, tool: string): string {
  return `${server}__${tool}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
}

function formatResult(result: Record<string, unknown>): string {
  const content = Array.isArray(result.content) ? (result.content as Array<Record<string, any>>) : [];
  const parts: string[] = [];
  for (const item of content) {
    if (item.type === 'text' && typeof item.text === 'string') parts.push(item.text);
    else if (item.type === 'image') parts.push(`[image: ${item.mimeType ?? 'unknown'}]`);
    else if (item.type === 'audio') parts.push(`[audio: ${item.mimeType ?? 'unknown'}]`);
    else if (item.type === 'resource') parts.push(item.resource?.text ?? `[resource: ${item.resource?.uri ?? ''}]`);
    else if (item.type === 'resource_link') parts.push(`[link: ${item.name ?? ''} ${item.uri ?? ''}]`);
  }
  if (!parts.length && result.structuredContent) parts.push(JSON.stringify(result.structuredContent, null, 2));
  return parts.join('\n\n') || '(empty result)';
}

async function connect(conn: Connection): Promise<void> {
  const cfg = conn.config;
  conn.status = 'connecting';
  const client = new Client({ name: 'clawdbot', version: '3.0.0' }, { capabilities: {} });
  const transport =
    cfg.transport === 'stdio'
      ? new StdioClientTransport({ command: cfg.command!, args: cfg.args ?? [], env: { ...getDefaultEnvironment(), ...(cfg.env ?? {}) }, cwd: cfg.cwd, stderr: 'pipe' })
      : cfg.transport === 'sse'
        ? new SSEClientTransport(new URL(cfg.url!), { requestInit: { headers: cfg.headers ?? {} } })
        : new StreamableHTTPClientTransport(new URL(cfg.url!), { requestInit: { headers: cfg.headers ?? {} } });

  if (transport instanceof StdioClientTransport) {
    transport.stderr?.on('data', (d: Buffer) => log.debug(`[${cfg.name}] ${d.toString().trim().slice(0, 500)}`));
  }
  client.onclose = () => {
    if (connections.get(cfg.name)?.client === client) {
      conn.status = 'error';
      conn.error = 'connection closed';
      conn.client = null;
    }
  };
  client.onerror = (e) => log.debug(`[${cfg.name}] ${errMsg(e)}`);

  await client.connect(transport, { timeout: 45_000 });
  conn.client = client;
  await refreshTools(conn);
  conn.status = 'connected';
  conn.error = undefined;

  client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
    log.info(`[${cfg.name}] tool list changed — refreshing`);
    await refreshTools(conn).catch((e) => log.warn(`[${cfg.name}] refresh failed: ${errMsg(e)}`));
  });
}

async function refreshTools(conn: Connection): Promise<void> {
  const cfg = conn.config;
  const tools: RemoteTool[] = [];
  let cursor: string | undefined;
  do {
    const res = await conn.client!.listTools(cursor ? { cursor } : undefined);
    tools.push(...(res.tools as unknown as RemoteTool[]));
    cursor = res.nextCursor;
  } while (cursor && tools.length < 500);

  conn.tools = tools.filter((t) => (!cfg.allowTools || cfg.allowTools.includes(t.name)) && !cfg.denyTools?.includes(t.name));
  registry.unregisterWhere((t) => t.source === 'mcp' && t.category === `mcp:${cfg.name}`);
  let registered = 0;
  for (const remote of conn.tools) {
    const risk = classifyRisk(remote);
    if (cfg.readOnly && risk !== 'read') continue;
    registry.register(wrapTool(conn, remote, risk));
    registered++;
  }
  log.info(`MCP ${cfg.name}: ${registered} tools available (${cfg.transport})`);
}

function wrapTool(conn: Connection, remote: RemoteTool, risk: Risk): Tool<Record<string, unknown>> {
  const cfg = conn.config;
  const schema = remote.inputSchema && typeof remote.inputSchema === 'object' ? { ...remote.inputSchema } : { type: 'object', properties: {} };
  if (schema.type !== 'object') schema.type = 'object';
  delete (schema as Record<string, unknown>).$schema;
  const title = remote.annotations?.title ?? remote.name;
  return {
    name: toolName(cfg.name, remote.name),
    description: `[${cfg.name}] ${(remote.description ?? title).slice(0, 900)}`,
    parameters: schema,
    risk,
    category: `mcp:${cfg.name}`,
    source: 'mcp',
    deferred: cfg.deferred ?? true,
    timeoutMs: (cfg.timeoutSec ?? 90) * 1000,
    label: () => `${cfg.name}: ${title.replace(/_/g, ' ')}`,
    validate: (raw) => validateAgainstJsonSchema(schema, raw),
    approval: (args) => {
      if (cfg.approval === 'never' || risk === 'read') return null;
      return { title: `${cfg.name} → ${title}`, detail: '```' + JSON.stringify(args, null, 2).slice(0, 1800) + '```' };
    },
    async run(args, ctx) {
      const call = async () => {
        if (!conn.client) await connect(conn);
        return conn.client!.callTool({ name: remote.name, arguments: args }, undefined, { timeout: (cfg.timeoutSec ?? 90) * 1000, signal: ctx.signal });
      };
      let result: Record<string, unknown>;
      try {
        result = (await call()) as Record<string, unknown>;
      } catch (error) {
        if (ctx.signal.aborted || conn.client) throw error;
        log.warn(`[${cfg.name}] call failed (${errMsg(error)}), reconnecting once`);
        result = (await call()) as Record<string, unknown>;
      }
      const text = formatResult(result);
      if (result.isError) throw new Error(text.slice(0, 2000));
      return { text, untrusted: true };
    },
  };
}

export async function initMCP(): Promise<void> {
  const servers = loadMCPConfig();
  if (!servers.length) {
    log.info('No MCP servers configured (add mcp.json — see mcp.example.json)');
    return;
  }
  await Promise.all(
    servers.map(async (cfg) => {
      const conn: Connection = { config: cfg, client: null, tools: [], status: 'connecting' };
      connections.set(cfg.name, conn);
      try {
        await connect(conn);
      } catch (error) {
        conn.status = 'error';
        conn.error = errMsg(error);
        log.error(`MCP ${cfg.name} failed to connect: ${conn.error}`);
      }
    }),
  );
}

export function mcpStatus(): { name: string; status: string; tools: number; transport: string; error?: string }[] {
  return [...connections.values()].map((c) => ({ name: c.config.name, status: c.status, tools: c.tools.length, transport: c.config.transport, error: c.error }));
}

export async function shutdownMCP(): Promise<void> {
  await Promise.all(
    [...connections.values()].map(async (c) => {
      try {
        await c.client?.close();
      } catch {
        /* ignore */
      }
    }),
  );
  connections.clear();
}
