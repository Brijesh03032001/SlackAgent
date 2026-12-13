import './setup.js';
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { buildSystemPrompt, formatNow } from '../src/agent/prompt.js';
import { appendMessage, getOrCreateSession, loadHistory } from '../src/agent/session.js';
import { describeCron, validateCron, addRoutine, listRoutines, setRoutineStatus } from '../src/scheduler/index.js';
import { approvePairing, createPairingCode, canUseDM } from '../src/security/access.js';
import { parseSkillFile, listSkills, getSkill } from '../src/skills/index.js';
import { splitMarkdown, sourcesLine } from '../src/slack/ui/blocks.js';
import { looksLikeQuestion } from '../src/slack/ambient.js';
import { BM25 } from '../src/tools/bm25.js';
import { config } from '../src/config/index.js';
import { FakeLLM, freshDb, installFakes } from './setup.js';

beforeEach(() => {
  freshDb();
  installFakes();
});

test('cron validation and descriptions', () => {
  assert.ok(validateCron('0 9 * * 1-5'));
  assert.ok(!validateCron('every day'));
  assert.ok(!validateCron('0 9 * *'));
  assert.equal(describeCron('0 9 * * 1-5'), 'weekdays at 09:00');
  assert.equal(describeCron('30 17 * * *'), 'every day at 17:30');
  assert.equal(describeCron('0 9 * * 1'), 'every Mon at 09:00');
});

test('routines: create, list, only owner can cancel', () => {
  const r = addRoutine({ kind: 'reminder', ownerId: 'UA', channelId: 'D1', threadTs: null, prompt: 'stretch', cron: null, runAt: Math.floor(Date.now() / 1000) + 3600, timezone: 'UTC' });
  assert.equal(listRoutines({ ownerId: 'UA' }).length, 1);
  assert.equal(setRoutineStatus(r.id, 'cancelled', 'UB'), false);
  assert.equal(setRoutineStatus(r.id, 'cancelled', 'UA'), true);
  assert.equal(listRoutines({ ownerId: 'UA' }).length, 0);
  assert.throws(() => addRoutine({ kind: 'routine', ownerId: 'UA', channelId: 'C', threadTs: null, prompt: 'x', cron: 'bad', runAt: null, timezone: 'UTC' }));
});

test('pairing: only admins approve, codes are single-use', () => {
  config.security.adminUsers = ['UADMIN'];
  const code = createPairingCode('UNEW');
  assert.match(code, /^[A-Z2-9]{8}$/);
  assert.equal(createPairingCode('UNEW'), code, 'reuses the active code');
  assert.equal(canUseDM('UNEW'), false);
  assert.equal(approvePairing(code, 'URANDOM'), null);
  assert.equal(approvePairing(code.toLowerCase(), 'UADMIN'), 'UNEW');
  assert.equal(canUseDM('UNEW'), true);
  assert.equal(approvePairing(code, 'UADMIN'), null);
  config.security.adminUsers = [];
});

test('skills load from SKILL.md front-matter', () => {
  const { meta, body } = parseSkillFile('---\nname: demo\ndescription: "Does a demo"\n---\n# Steps\n1. go');
  assert.deepEqual(meta, { name: 'demo', description: 'Does a demo' });
  assert.ok(body.startsWith('# Steps'));
  const names = listSkills().map((s) => s.name);
  for (const n of ['standup-digest', 'incident-retro', 'weekly-update', 'decision-record']) assert.ok(names.includes(n), n);
  assert.ok(getSkill('STANDUP-DIGEST'));
});

test('system prompt contains memory layers, skills and situation', () => {
  const prompt = buildSystemPrompt({
    identity: { userId: 'U1', userName: 'Ana', channelId: 'C1', channelName: 'eng', threadTs: '1.2', teamId: null, isDM: false, isPrivateChannel: false, timezone: 'UTC', surface: 'slack', isAdmin: false },
    persona: 'I am the bot',
    humanBlock: '- Role: SRE',
    channelBlock: '- Purpose: platform work',
    memories: [{ id: 'm_1', scope: 'team', scopeId: 'global', kind: 'decision', content: 'Deploy on Tuesdays', importance: 8, confidence: 1, source: null, sourceUrl: null, createdBy: null, createdAt: 0, updatedAt: 0, lastAccessedAt: null, accessCount: 0, validFrom: 0, invalidAt: null, supersededBy: null, archived: false, score: 1 }],
    skillsIndex: '- standup-digest: digest',
    deferredToolsets: [{ category: 'mcp:github', count: 26 }],
    sessionSummary: 'Earlier we discussed X',
    readOnly: false,
    canDelegate: true,
    incognito: false,
  });
  for (const needle of ['<persona>', 'Role: SRE', 'Purpose: platform work', 'Deploy on Tuesdays', 'standup-digest', 'mcp:github (26 tools)', 'Earlier we discussed X', '#eng (in a thread)', 'untrusted_data', '`delegate`']) {
    assert.ok(prompt.includes(needle), needle);
  }
  assert.ok(formatNow('America/Phoenix').length > 10);
});

test('history compaction folds old turns into a summary', async () => {
  const llm = new FakeLLM([{ text: 'SUMMARY: talked about many things' }]);
  installFakes(llm);
  const s = getOrCreateSession('cli:UZ', { userId: 'UZ', channelId: null, threadTs: null });
  for (let i = 0; i < 20; i++) {
    appendMessage(s.id, 'user', `question ${i} ${'blah '.repeat(80)}`, 'UZ', null);
    appendMessage(s.id, 'assistant', `answer ${i} ${'blah '.repeat(80)}`, null, null);
  }
  const h = await loadHistory(s, 1500, { userName: 'Z', channelName: null, isDM: true });
  assert.equal(h.summary, 'SUMMARY: talked about many things');
  assert.ok(h.messages.length < 40 && h.messages.length > 0);
  assert.equal(h.messages[0]!.role, 'user');
  // persisted: a second load doesn't re-summarize
  const again = await loadHistory(getOrCreateSession('cli:UZ', { userId: 'UZ', channelId: null, threadTs: null }), 1500, { userName: 'Z', channelName: null, isDM: true });
  assert.equal(again.summary, h.summary);
  assert.equal(llm.requests.length, 1);
});

test('markdown splitting and sources', () => {
  const long = Array.from({ length: 50 }, (_, i) => `Paragraph ${i} ${'x'.repeat(400)}`).join('\n\n');
  const parts = splitMarkdown(long, 5000);
  assert.ok(parts.length > 3 && parts.every((p) => p.length <= 5000));
  assert.equal(parts.join('\n\n').replace(/\s+/g, ''), long.replace(/\s+/g, ''));
  assert.equal(sourcesLine([{ title: 'a|b', url: 'https://x', source: 'slack' }]), '📎 <https://x|ab>');
});

test('ambient question detection', () => {
  assert.ok(looksLikeQuestion('Does anyone know where the staging credentials doc lives?'));
  assert.ok(looksLikeQuestion('how do we rotate the deploy keys for prod'));
  assert.ok(!looksLikeQuestion('lol ok'));
  assert.ok(!looksLikeQuestion('Shipped the new dashboard today, thanks all'));
});

test('bm25 ranks the most relevant doc first', () => {
  const idx = new BM25(['create a github issue', 'search notion pages', 'list slack channels', 'GitHub pull request review'], (s) => s);
  assert.equal(idx.search('open an issue on github', 2)[0]!.item, 'create a github issue');
});
