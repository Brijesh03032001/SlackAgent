/**
 * Central, validated configuration.
 *
 * Everything is read from the environment (.env). Slack credentials are optional
 * at load time so that the CLI tools (`npm run chat`, `npm run doctor`) work without
 * a Slack app; `requireSlack()` enforces them when the bot itself starts.
 */
import 'dotenv/config';
import { z } from 'zod';

const bool = (def: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v.trim() === '' ? def : ['1', 'true', 'yes', 'on'].includes(v.trim().toLowerCase())));

const int = (def: number) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v.trim() === '' ? def : Number.parseInt(v, 10)))
    .pipe(z.number().int().nonnegative());

const num = (def: number) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v.trim() === '' ? def : Number.parseFloat(v)))
    .pipe(z.number());

const list = z
  .string()
  .optional()
  .transform((v) => (v ? v.split(',').map((s) => s.trim()).filter(Boolean) : []));

const str = (def: string) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v.trim() === '' ? def : v.trim()));

const optStr = z
  .string()
  .optional()
  .transform((v) => (v === undefined || v.trim() === '' ? undefined : v.trim()));

const EnvSchema = z.object({
  BOT_NAME: str('ClawdBot'),

  // Slack
  SLACK_BOT_TOKEN: optStr,
  SLACK_APP_TOKEN: optStr,
  SLACK_SIGNING_SECRET: optStr,
  SLACK_USER_TOKEN: optStr,

  // CreateAI (ASU). CREATEAI_ACCESS_TOKEN is the project service token; CREATEAI_API_KEY is
  // accepted as an older alias. The same token works for /query and the OpenAI-compatible /v1.
  CREATEAI_ACCESS_TOKEN: optStr,
  CREATEAI_API_KEY: optStr,
  CREATEAI_QUERY_URL: optStr,
  CREATEAI_BASE_URL: optStr,
  // auto: OpenAI-compatible /v1 (native streaming + tool calls), switching to /query if /v1 is unavailable.
  CREATEAI_API_MODE: z.enum(['auto', 'openai', 'query']).optional().default('auto'),
  AGENT_MODEL: str('aws/claude5_5_sonnet'),
  FAST_MODEL: str('aws/claude5_5_haiku'),
  EMBEDDING_MODEL: str('openai/te3s'),
  RERANK_ENABLED: bool(true),
  RERANK_MODEL: str('amazon_rerank'),
  RERANK_PROVIDER: str('aws'),
  MAX_OUTPUT_TOKENS: int(4096),
  LLM_TIMEOUT_SEC: int(120),

  // Storage
  DATABASE_PATH: str('./data/clawd.db'),
  SKILLS_DIR: str('./skills'),
  MCP_CONFIG: str('./mcp.json'),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).optional().default('info'),
  TIMEZONE: optStr,

  // Agent loop limits
  AGENT_MAX_STEPS: int(14),
  AGENT_TIMEOUT_SEC: int(300),
  CONTEXT_TOKEN_BUDGET: int(40000),
  TOOL_RESULT_MAX_CHARS: int(12000),
  // With more usable tools than this, deferred tools load only when a message needs them.
  TOOL_SEARCH_THRESHOLD: int(8),
  SUBAGENT_MAX_STEPS: int(8),

  // Security
  DM_POLICY: z.enum(['open', 'pairing', 'allowlist']).optional().default('pairing'),
  ALLOWED_USERS: list,
  ALLOWED_CHANNELS: list,
  ADMIN_USERS: list,
  APPROVAL_MODE: z.enum(['smart', 'always', 'never']).optional().default('smart'),
  APPROVAL_TIMEOUT_MIN: int(10),
  RATE_LIMIT_PER_10MIN: int(30),

  // Spend limits in US dollars, as CreateAI reports them (0 = no limit). Days use TIMEZONE.
  DAILY_BUDGET_USD: num(3),
  USER_DAILY_BUDGET_USD: num(1),
  BACKGROUND_BUDGET_PERCENT: int(80),

  // Features
  MEMORY_ENABLED: bool(true),
  KNOWLEDGE_ENABLED: bool(true),
  STREAMING_ENABLED: bool(true),
  NATIVE_STREAMING: bool(true),
  AMBIENT_ENABLED: bool(true),
  AMBIENT_DELAY_MIN: int(10),
  AMBIENT_MIN_SCORE: num(0.55),
  LIVE_INDEXING: bool(true),
  INDEX_INTERVAL_MIN: int(60),
  INDEX_BACKFILL_DAYS: int(90),
  DREAM_CRON: str('0 3 * * *'),
  CLI_USER_ID: str('local-user'),
});

const parsed = EnvSchema.safeParse(process.env);
if (!parsed.success) {
  console.error('❌ Invalid configuration:');
  for (const issue of parsed.error.issues) console.error(`  - ${issue.path.join('.')}: ${issue.message}`);
  process.exit(1);
}
const env = parsed.data;

const systemTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

const DEFAULT_BASE = 'https://api-main.aiml.asu.edu';

/** The gateway origin: CREATEAI_BASE_URL if set, else the origin of CREATEAI_QUERY_URL. */
function resolveBaseUrl(): string {
  const explicit = env.CREATEAI_BASE_URL?.replace(/\/+$/, '').replace(/\/v1$/, '');
  if (explicit) return explicit;
  if (env.CREATEAI_QUERY_URL) {
    try {
      return new URL(env.CREATEAI_QUERY_URL).origin;
    } catch {
      console.error(`❌ CREATEAI_QUERY_URL is not a valid URL: ${env.CREATEAI_QUERY_URL}`);
      process.exit(1);
    }
  }
  return DEFAULT_BASE;
}
const baseUrl = resolveBaseUrl();

export const config = {
  botName: env.BOT_NAME,
  slack: {
    botToken: env.SLACK_BOT_TOKEN,
    appToken: env.SLACK_APP_TOKEN,
    signingSecret: env.SLACK_SIGNING_SECRET,
    userToken: env.SLACK_USER_TOKEN,
  },
  llm: {
    apiKey: env.CREATEAI_ACCESS_TOKEN ?? env.CREATEAI_API_KEY,
    baseUrl,
    queryUrl: env.CREATEAI_QUERY_URL ?? `${baseUrl}/query`,
    apiMode: env.CREATEAI_API_MODE,
    agentModel: env.AGENT_MODEL,
    fastModel: env.FAST_MODEL,
    embeddingModel: env.EMBEDDING_MODEL,
    rerank: { enabled: env.RERANK_ENABLED, model: env.RERANK_MODEL, provider: env.RERANK_PROVIDER },
    maxOutputTokens: env.MAX_OUTPUT_TOKENS,
    timeoutMs: env.LLM_TIMEOUT_SEC * 1000,
  },
  storage: {
    databasePath: env.DATABASE_PATH,
    skillsDir: env.SKILLS_DIR,
    mcpConfig: env.MCP_CONFIG,
  },
  logLevel: env.LOG_LEVEL,
  timezone: env.TIMEZONE ?? systemTz,
  agent: {
    maxSteps: env.AGENT_MAX_STEPS,
    timeoutMs: env.AGENT_TIMEOUT_SEC * 1000,
    contextTokenBudget: env.CONTEXT_TOKEN_BUDGET,
    toolResultMaxChars: env.TOOL_RESULT_MAX_CHARS,
    toolSearchThreshold: env.TOOL_SEARCH_THRESHOLD,
    subagentMaxSteps: env.SUBAGENT_MAX_STEPS,
  },
  security: {
    dmPolicy: env.DM_POLICY,
    allowedUsers: env.ALLOWED_USERS,
    allowedChannels: env.ALLOWED_CHANNELS,
    adminUsers: env.ADMIN_USERS,
    approvalMode: env.APPROVAL_MODE,
    approvalTimeoutMs: env.APPROVAL_TIMEOUT_MIN * 60_000,
    rateLimitPer10Min: env.RATE_LIMIT_PER_10MIN,
  },
  budget: {
    dailyUsd: env.DAILY_BUDGET_USD,
    userDailyUsd: env.USER_DAILY_BUDGET_USD,
    /** Background work (memory, indexing, ambient, routines, nightly cleanup) pauses at this % of the daily budget. */
    backgroundPercent: Math.min(100, env.BACKGROUND_BUDGET_PERCENT),
  },
  features: {
    memory: env.MEMORY_ENABLED,
    knowledge: env.KNOWLEDGE_ENABLED,
    streaming: env.STREAMING_ENABLED,
    nativeStreaming: env.NATIVE_STREAMING,
    ambient: env.AMBIENT_ENABLED,
    ambientDelayMs: env.AMBIENT_DELAY_MIN * 60_000,
    ambientMinScore: env.AMBIENT_MIN_SCORE,
    liveIndexing: env.LIVE_INDEXING,
    indexIntervalMs: env.INDEX_INTERVAL_MIN * 60_000,
    indexBackfillDays: env.INDEX_BACKFILL_DAYS,
    dreamCron: env.DREAM_CRON,
  },
  cliUserId: env.CLI_USER_ID,
};

export type AppConfig = typeof config;

/** Throws a readable error when the Slack credentials needed to run the bot are missing. */
export function requireSlack(): { botToken: string; appToken: string } {
  const { botToken, appToken } = config.slack;
  if (!botToken || !appToken) {
    throw new Error('SLACK_BOT_TOKEN and SLACK_APP_TOKEN are required to start the Slack bot (see .env.example).');
  }
  return { botToken, appToken };
}

/** Throws a readable error when the CreateAI token is missing. */
export function requireLLM(): string {
  if (!config.llm.apiKey) {
    throw new Error('CREATEAI_ACCESS_TOKEN is not set. Add your ASU CreateAI service token to .env (see .env.example).');
  }
  return config.llm.apiKey;
}
