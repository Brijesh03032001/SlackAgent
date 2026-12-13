/** `npm run dream`: run memory consolidation now and print the dream journal entry. */
import { bootstrap } from '../bootstrap.js';
import { requireLLM } from '../config/index.js';
import { dream } from '../memory/consolidator.js';
import { backfillMemoryEmbeddings } from '../memory/store.js';

async function main(): Promise<void> {
  requireLLM();
  await bootstrap({ mcp: false });
  await backfillMemoryEmbeddings(1000);
  const result = await dream();
  console.log(result ? `🌙 ${result.summary}\n${JSON.stringify(result.stats, null, 2)}` : 'Already running.');
  process.exit(0);
}

main().catch((e) => {
  console.error(`\x1b[31m${e instanceof Error ? e.message : String(e)}\x1b[0m`);
  process.exit(1);
});
