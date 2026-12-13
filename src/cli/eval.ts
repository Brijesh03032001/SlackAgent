/**
 * `npm run eval`: run the agent against evals/cases.json with the real CreateAI model and grade it.
 * Uses a throwaway database (data/eval.db) and denies every approval, so nothing real is touched.
 * Cases run in order, so later cases can depend on memories written by earlier ones.
 *
 * Checks per case: called / not_called tools, contains_any / not_contains text, max_tool_calls.
 */
import './evalenv.js';
import { readFileSync } from 'node:fs';
import { bootstrap } from '../bootstrap.js';
import { runAgent } from '../agent/runtime.js';
import { config, requireLLM } from '../config/index.js';
import { flushExtractions } from '../memory/extractor.js';

interface Case {
  name: string;
  input: string;
  expect: { called?: string[]; not_called?: string[]; contains_any?: string[]; not_contains?: string[]; max_tool_calls?: number };
}

async function main(): Promise<void> {
  requireLLM();
  await bootstrap({ mcp: false });
  const cases = JSON.parse(readFileSync(process.argv[2] ?? 'evals/cases.json', 'utf8')) as Case[];
  const only = process.argv[3];
  let passed = 0;
  let tokens = 0;
  const started = Date.now();
  console.log(`\x1b[1m🧪 ${cases.length} eval cases · model ${config.llm.agentModel}\x1b[0m\n`);

  for (const c of cases) {
    if (only && !c.name.includes(only)) continue;
    const r = await runAgent({
      input: c.input,
      sessionId: `cli:eval-${c.name.replace(/\W+/g, '-')}`,
      trigger: 'eval',
      approve: async () => false,
      identity: { userId: 'UEVAL', userName: 'Eval User', channelId: null, channelName: null, threadTs: null, teamId: null, isDM: true, isPrivateChannel: false, timezone: config.timezone, surface: 'cli', isAdmin: false },
    });
    tokens += r.usage.promptTokens + r.usage.completionTokens;
    const text = r.text.toLowerCase();
    const failures: string[] = [];
    if (r.status !== 'ok') failures.push(`run ${r.status}: ${r.error}`);
    for (const t of c.expect.called ?? []) if (!r.toolsUsed.includes(t)) failures.push(`expected tool ${t}`);
    for (const t of c.expect.not_called ?? []) if (r.toolsUsed.includes(t)) failures.push(`must not call ${t}`);
    if (c.expect.contains_any && !c.expect.contains_any.some((s) => text.includes(s.toLowerCase()))) failures.push(`expected one of: ${c.expect.contains_any.join(' | ')}`);
    for (const s of c.expect.not_contains ?? []) if (text.includes(s.toLowerCase())) failures.push(`must not contain "${s}"`);
    if (c.expect.max_tool_calls !== undefined && r.toolsUsed.length > c.expect.max_tool_calls) failures.push(`used ${r.toolsUsed.length} tools (max ${c.expect.max_tool_calls})`);
    if (!failures.length) passed++;
    console.log(`${failures.length ? '\x1b[31m✘' : '\x1b[32m✔'}\x1b[0m ${c.name} \x1b[2m(${(r.durationMs / 1000).toFixed(1)}s, tools: ${r.toolsUsed.join(', ') || 'none'})\x1b[0m`);
    for (const f of failures) console.log(`    \x1b[31m${f}\x1b[0m`);
    if (failures.length) console.log(`    \x1b[2m↳ ${r.text.replace(/\s+/g, ' ').slice(0, 200)}\x1b[0m`);
    await flushExtractions(); // let memory formation finish before the next case
  }
  const total = only ? cases.filter((c) => c.name.includes(only)).length : cases.length;
  console.log(`\n\x1b[1m${passed}/${total} passed\x1b[0m · ${tokens.toLocaleString()} tokens · ${((Date.now() - started) / 1000).toFixed(0)}s`);
  process.exit(passed === total ? 0 : 1);
}

main().catch((e) => {
  console.error(`\x1b[31m${e instanceof Error ? e.message : String(e)}\x1b[0m`);
  process.exit(1);
});
