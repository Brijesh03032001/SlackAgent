/** `npm run index-now`: backfill and index every channel the bot is in, then print stats. */
import { bootstrap } from '../bootstrap.js';
import { requireSlack } from '../config/index.js';
import { backfillAll, embedPending, knowledgeStats } from '../knowledge/indexer.js';
import { setTeamUrl, requireWeb } from '../slack/directory.js';

async function main(): Promise<void> {
  requireSlack();
  await bootstrap({ mcp: false, slackWeb: true });
  const auth = await requireWeb().auth.test();
  if (auth.url) setTeamUrl(auth.url as string);
  console.log('📚 Backfilling channels…');
  const r = await backfillAll({ maxPagesPerChannel: 50 });
  let embedded = 0;
  for (let n = await embedPending(); n > 0; n = await embedPending()) embedded += n;
  console.log(`Done: ${r.messages} new messages from ${r.channels} channels; ${embedded} chunks embedded.`);
  console.log(knowledgeStats());
  process.exit(0);
}

main().catch((e) => {
  console.error(`\x1b[31m${e instanceof Error ? e.message : String(e)}\x1b[0m`);
  process.exit(1);
});
