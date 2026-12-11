'use strict';
// The tool table: this module calls only the read tools it lists, each with its
// exact argument keys. A tool outside the table (update_issue, and every other
// tool Sentry's server offers) is refused before any call reaches the remote.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {fakeCtx, result} = require('./fake-ctx');
const remote = require('../lib/remote');

const ROOT = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const offered = require('./fixtures/sentry-tools.json').tools;
const TABLE = Object.keys(remote.TOOLS).sort();
// any tool answers, so a refusal can only come from the module itself
const anyAnswer = new Proxy({}, {get: () => result({})});

test('the table holds the read tools only, and the manifest declares exactly them', () => {
  assert.deepStrictEqual(TABLE, ['find_organizations', 'get_issue_details', 'search_issues']);
  const remotes = pkg.countinghouse.remotes;
  assert.strictEqual(remotes.length, 1);
  assert.deepStrictEqual(remotes[0].tools.slice().sort(), TABLE);
  assert.strictEqual(remotes[0].name, remote.REMOTE);
  // the credential goes as Sentry's server takes it: SENTRY_TOKEN, in the Authorization header, with the Sentry-Bearer scheme
  assert.deepStrictEqual(remotes[0].credential, {env: 'SENTRY_TOKEN', header: 'Authorization', scheme: 'Sentry-Bearer'});
  // (the manifest's url is the product's own: checked for its form, not restated here)
  const u = new URL(remotes[0].url);
  assert.strictEqual(u.protocol, 'https:');
  assert.strictEqual(u.username + u.password + u.search + u.hash, '');
  // every tool in the table is one the server offers
  for (const t of TABLE) assert.ok(offered.includes(t), t);
});

test('update_issue is refused before any call', async () => {
  const ctx = fakeCtx(anyAnswer);
  await assert.rejects(remote.request(ctx, 'update_issue', {organizationSlug: 'acme-example', issueId: 'CH-1', status: 'resolved'}),
    (e) => e.code === 'TOOL_NOT_IN_TABLE');
  assert.strictEqual(ctx.calls.length, 0);
});

test('get_event_stacktrace is refused before any call (get_issue_details carries the frames)', async () => {
  const ctx = fakeCtx(anyAnswer);
  await assert.rejects(remote.request(ctx, 'get_event_stacktrace', {organizationSlug: 'acme-example', regionUrl: 'https://us.sentry.io', issueId: 'CH-E2E-1'}),
    (e) => e.code === 'TOOL_NOT_IN_TABLE');
  assert.strictEqual(ctx.calls.length, 0);
});

test('every tool the server offers outside the table is refused before any call', async () => {
  const outside = offered.filter((t) => !TABLE.includes(t));
  assert.ok(outside.length > 70, `${outside.length} tools outside the table`);
  for (const t of outside) {
    const ctx = fakeCtx(anyAnswer);
    await assert.rejects(remote.request(ctx, t, {}), (e) => e.code === 'TOOL_NOT_IN_TABLE', t);
    assert.strictEqual(ctx.calls.length, 0, t);
  }
});

test('a tool in the table goes out with exactly its keys; any other key or a missing one is refused before the call', async () => {
  const args = {
    find_organizations: {query: 'acme-example'},
    search_issues: {organizationSlug: 'acme-example', regionUrl: 'https://us.sentry.io', query: 'is:unresolved', limit: 10, sort: 'freq', period: '14d'},
    get_issue_details: {organizationSlug: 'acme-example', regionUrl: 'https://us.sentry.io', issueId: 'CH-E2E-1'}
  };
  assert.deepStrictEqual(Object.keys(args).sort(), TABLE);
  for (const t of TABLE) {
    // the twin: exactly the keys, sent
    const ok = fakeCtx(anyAnswer);
    await remote.request(ok, t, args[t]);
    assert.strictEqual(ok.calls.length, 1, t);
    assert.deepStrictEqual(ok.calls[0].keys, Object.keys(args[t]).sort(), t);
    // one key more (a write's, or an alias), or one key fewer: refused, nothing sent
    for (const extra of ['status', 'issueUrl', 'fresh', 'eventId', 'cursor']) {
      if (extra in args[t]) continue;
      const ctx = fakeCtx(anyAnswer);
      await assert.rejects(remote.request(ctx, t, {...args[t], [extra]: 'x'}), (e) => e.code === 'ARGUMENTS_NOT_IN_TABLE', `${t} +${extra}`);
      assert.strictEqual(ctx.calls.length, 0, `${t} +${extra}`);
    }
    const fewer = {...args[t]};
    delete fewer[Object.keys(fewer)[0]];
    // (find_organizations with none left is its no-argument form: the test after this one)
    if (t === 'find_organizations') continue;
    const ctx = fakeCtx(anyAnswer);
    await assert.rejects(remote.request(ctx, t, fewer), (e) => e.code === 'ARGUMENTS_NOT_IN_TABLE', `${t} -1`);
    assert.strictEqual(ctx.calls.length, 0, `${t} -1`);
  }
});

test('search_issues\' period goes out only as one of the four the module maps to; any other is refused before the call', async () => {
  const base = {organizationSlug: 'acme-example', regionUrl: 'https://us.sentry.io', query: 'is:unresolved', limit: 10, sort: 'freq'};
  for (const period of ['24h', '7d', '14d', '30d']) {
    const ok = fakeCtx(anyAnswer);
    await remote.request(ok, 'search_issues', {...base, period});
    assert.strictEqual(ok.calls.length, 1, period);
  }
  for (const period of ['1d', '1h', '90d', '2d', '', 14, null, ['14d'], '14d ']) {
    const ctx = fakeCtx(anyAnswer);
    await assert.rejects(remote.request(ctx, 'search_issues', {...base, period}), (e) => e.code === 'ARGUMENTS_NOT_IN_TABLE', String(period));
    assert.strictEqual(ctx.calls.length, 0, String(period));
  }
});

test('the source names no tool of the server but the table\'s', () => {
  const outside = offered.filter((t) => !TABLE.includes(t));
  const files = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, {withFileTypes: true})) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else if (f.endsWith('.js')) files.push(f); } };
  walk(path.join(ROOT, 'lib'));
  walk(path.join(ROOT, 'handlers'));
  assert.ok(files.length > 0);
  for (const f of files) {
    const text = fs.readFileSync(f, 'utf8');
    for (const t of outside) assert.ok(!new RegExp(`\\b${t}\\b`).test(text), `${path.relative(ROOT, f)} names ${t}`);
  }
});

test('find_organizations also goes out with no argument (every org the token sees, for an unset sentryOrg); no other tool does', async () => {
  const ok = fakeCtx(anyAnswer);
  await remote.request(ok, 'find_organizations', {});
  assert.strictEqual(ok.calls.length, 1);
  assert.deepStrictEqual(ok.calls[0].keys, []);
  for (const t of TABLE.filter((x) => x !== 'find_organizations')) {
    const ctx = fakeCtx(anyAnswer);
    await assert.rejects(remote.request(ctx, t, {}), (e) => e.code === 'ARGUMENTS_NOT_IN_TABLE', t);
    assert.strictEqual(ctx.calls.length, 0, t);
  }
  // a page's cursor is still not sent: a list with more pages is read as incomplete
  const cursor = fakeCtx(anyAnswer);
  await assert.rejects(remote.request(cursor, 'find_organizations', {cursor: 'x'}), (e) => e.code === 'ARGUMENTS_NOT_IN_TABLE');
  assert.strictEqual(cursor.calls.length, 0);
});

test('sentryOrg is declared, not required: unset, the only organization the token sees is used', () => {
  const s = pkg.countinghouse.settings;
  assert.deepStrictEqual(Object.keys(s), ['sentryOrg']);
  assert.deepStrictEqual(s.sentryOrg, {type: 'string', maxLength: 50, title: 'Sentry organization',
    description: 'The slug of the sentry.io organization to read issues from. Leave it unset if your Sentry key can see only one organization; that one is used.'});
});
