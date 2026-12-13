/** Shared startup for the bot and the CLI tools. */
import { config } from './config/index.js';
import { initDb } from './db/index.js';
import { initMCP } from './mcp/manager.js';
import { registerBuiltinTools } from './tools/builtin/index.js';
import { initSlackWeb } from './slack/directory.js';

let booted = false;

export async function bootstrap(opts: { mcp?: boolean; slackWeb?: boolean } = {}): Promise<void> {
  if (booted) return;
  booted = true;
  initDb(config.storage.databasePath);
  if (opts.slackWeb && config.slack.botToken) initSlackWeb(config.slack.botToken, config.slack.userToken);
  registerBuiltinTools();
  if (opts.mcp !== false) await initMCP();
}
