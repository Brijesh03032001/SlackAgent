import './setup.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractJSON } from '../src/llm/json.js';
import { truncateMiddle } from '../src/llm/tokens.js';
import { containsSecret, redactSecrets } from '../src/security/redact.js';
import { sanitizeOutbound } from '../src/security/sanitize.js';
import { decodeSlack } from '../src/slack/directory.js';
import { htmlToText, isPrivateAddress } from '../src/tools/builtin/web.js';
import { interpolate } from '../src/mcp/config.js';
import { classifyRisk } from '../src/mcp/manager.js';

test('redacts common secrets', () => {
  const text = 'token xoxb-123456789012-abcdefghijkl and ghp_abcdefghijklmnopqrstuvwxyz123456 and password: hunter22 and Bearer abcdefghijklmnopqrstuvwxyz';
  const out = redactSecrets(text);
  assert.ok(!out.includes('xoxb-1234'));
  assert.ok(!out.includes('ghp_abc'));
  assert.ok(!out.includes('hunter22'));
  assert.ok(out.includes('Bearer [REDACTED]'));
  assert.ok(containsSecret('my key is sk-proj-abcdefghijklmnop1234567890'));
  assert.ok(!containsSecret('we deploy on tuesdays'));
});

test('never pings the whole channel', () => {
  assert.ok(!sanitizeOutbound('hey <!channel> look').includes('<!channel>'));
  assert.ok(!/(^|\s)@here\b/.test(sanitizeOutbound('ping @here now')));
  assert.equal(sanitizeOutbound('email me at a@b.com'), 'email me at a@b.com');
});

test('extracts JSON from messy model output', () => {
  assert.deepEqual(extractJSON('Sure! ```json\n{"a": 1, "b": "x}"}\n``` done'), { a: 1, b: 'x}' });
  assert.deepEqual(extractJSON('prefix {"ops":[{"x":[1,2]}]} suffix'), { ops: [{ x: [1, 2] }] });
  assert.throws(() => extractJSON('no json here'));
});

test('truncates long text keeping head and tail', () => {
  const t = truncateMiddle('a'.repeat(100) + 'END', 50);
  assert.ok(t.length < 120);
  assert.ok(t.endsWith('END'));
  assert.ok(t.includes('omitted'));
});

test('decodes Slack markup', () => {
  const names = new Map([['U1', 'Alice']]);
  assert.equal(decodeSlack('hi <@U1> see <#C1|eng> and <https://x.dev|docs> &amp; more', names), 'hi @Alice see #eng and docs (https://x.dev) & more');
});

test('SSRF guard blocks private networks', () => {
  for (const ip of ['10.0.0.1', '127.0.0.1', '192.168.1.5', '172.20.1.1', '169.254.169.254', '::1', 'fd00::1', '::ffff:10.0.0.1']) assert.ok(isPrivateAddress(ip), ip);
  for (const ip of ['8.8.8.8', '172.32.0.1', '1.1.1.1']) assert.ok(!isPrivateAddress(ip), ip);
});

test('html to text strips scripts and tags', () => {
  assert.equal(htmlToText('<html><script>evil()</script><p>Hello <b>world</b></p></html>'), 'Hello world');
});

test('MCP env interpolation and risk classification', () => {
  process.env.TEST_TOKEN = 'abc';
  assert.equal(interpolate('Bearer ${TEST_TOKEN}'), 'Bearer abc');
  assert.equal(interpolate('$TEST_TOKEN'), 'abc');
  assert.equal(classifyRisk({ name: 'search_issues', inputSchema: {} }), 'read');
  assert.equal(classifyRisk({ name: 'create_issue', inputSchema: {} }), 'write');
  assert.equal(classifyRisk({ name: 'delete_repo', inputSchema: {} }), 'destructive');
  assert.equal(classifyRisk({ name: 'mystery', inputSchema: {} }), 'write');
  assert.equal(classifyRisk({ name: 'create_issue', inputSchema: {}, annotations: { readOnlyHint: true } }), 'read');
});
