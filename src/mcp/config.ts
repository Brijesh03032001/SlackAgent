/**
 * MCP server configuration.
 *
 * Reads `mcp.json` in the Claude Desktop / Claude Code format (so you can paste configs from
 * any MCP server README), with `${ENV_VAR}` interpolation and a few extra per-server options:
 *
 * {
 *   "mcpServers": {
 *     "github": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"],
 *                 "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "${GITHUB_PERSONAL_ACCESS_TOKEN}" } },
 *     "linear": { "type": "http", "url": "https://mcp.linear.app/mcp",
 *                 "headers": { "Authorization": "Bearer ${LINEAR_API_KEY}" }, "readOnly": true }
 *   }
 * }
 *
 * Extra options: readOnly, allowTools, denyTools, approval ("auto" | "always" | "never"),
 * deferred (default true), timeoutSec, disabled.
 * Falls back to the legacy mcp-config.json and to GITHUB_PERSONAL_ACCESS_TOKEN / NOTION_API_TOKEN.
 */
import { existsSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import { config } from '../config/index.js';
import { createLogger, errMsg } from '../logger.js';

const log = createLogger('mcp-config');

const ServerSchema = z.object({
  type: z.enum(['stdio', 'http', 'sse']).optional(),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  cwd: z.string().optional(),
  url: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  readOnly: z.boolean().optional(),
  allowTools: z.array(z.string()).optional(),
  denyTools: z.array(z.string()).optional(),
  approval: z.enum(['auto', 'always', 'never']).optional(),
  deferred: z.boolean().optional(),
  timeoutSec: z.number().optional(),
  disabled: z.boolean().optional(),
});

export type MCPServerConfig = z.infer<typeof ServerSchema> & { name: string; transport: 'stdio' | 'http' | 'sse' };

export function interpolate(value: string): string {
  return value.replace(/\$\{([A-Z0-9_]+)\}/gi, (_m, name: string) => process.env[name] ?? '').replace(/^\$([A-Z0-9_]+)$/i, (_m, name: string) => process.env[name] ?? '');
}

function interpolateRecord(rec?: Record<string, string>): Record<string, string> | undefined {
  if (!rec) return undefined;
  return Object.fromEntries(Object.entries(rec).map(([k, v]) => [k, interpolate(v)]));
}

function normalize(name: string, raw: unknown): MCPServerConfig | null {
  const parsed = ServerSchema.safeParse(raw);
  if (!parsed.success) {
    log.warn(`Ignoring MCP server "${name}": ${parsed.error.issues.map((i) => i.message).join('; ')}`);
    return null;
  }
  const s = parsed.data;
  const transport = s.type ?? (s.url ? 'http' : 'stdio');
  if (transport === 'stdio' && !s.command) {
    log.warn(`Ignoring MCP server "${name}": stdio servers need "command"`);
    return null;
  }
  if (transport !== 'stdio' && !s.url) {
    log.warn(`Ignoring MCP server "${name}": ${transport} servers need "url"`);
    return null;
  }
  return {
    ...s,
    name: name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 24),
    transport,
    url: s.url ? interpolate(s.url) : undefined,
    env: interpolateRecord(s.env),
    headers: interpolateRecord(s.headers),
    args: s.args?.map(interpolate),
  };
}

export function loadMCPConfig(): MCPServerConfig[] {
  const path = config.storage.mcpConfig;
  if (existsSync(path)) {
    try {
      const json = JSON.parse(readFileSync(path, 'utf8')) as { mcpServers?: Record<string, unknown> };
      return Object.entries(json.mcpServers ?? {})
        .map(([name, raw]) => normalize(name, raw))
        .filter((s): s is MCPServerConfig => Boolean(s) && !s!.disabled);
    } catch (error) {
      log.error(`Could not read ${path}: ${errMsg(error)}`);
      return [];
    }
  }

  if (existsSync('mcp-config.json')) {
    try {
      const legacy = JSON.parse(readFileSync('mcp-config.json', 'utf8')) as { servers?: Array<{ name: string } & Record<string, unknown>> };
      log.info('Using legacy mcp-config.json (consider migrating to mcp.json)');
      return (legacy.servers ?? []).map((s) => normalize(s.name, s)).filter((s): s is MCPServerConfig => Boolean(s));
    } catch (error) {
      log.error(`Could not read mcp-config.json: ${errMsg(error)}`);
    }
  }

  const servers: MCPServerConfig[] = [];
  const github = process.env.GITHUB_PERSONAL_ACCESS_TOKEN || process.env.GITHUB_TOKEN;
  if (github) {
    servers.push({
      name: 'github',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: github },
    });
  }
  const notion = process.env.NOTION_API_TOKEN || process.env.NOTION_TOKEN;
  if (notion) {
    servers.push({
      name: 'notion',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@notionhq/notion-mcp-server'],
      env: { OPENAPI_MCP_HEADERS: JSON.stringify({ Authorization: `Bearer ${notion}`, 'Notion-Version': '2022-06-28' }) },
    });
  }
  return servers;
}
