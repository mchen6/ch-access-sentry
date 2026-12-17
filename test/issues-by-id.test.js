'use strict';
// sentryService.issuesById: 1 to 10 Sentry short ids -> each issue in the
// organization, in recentIssues' issue shape plus its status. The same org
// check and refusals as recentIssues; one get_issue_details per id, at most 3
// at once; only the listed fields kept; each id either in issues or in
// coverage.notChecked, in the order asked.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const {fakeCtx, result, refused} = require('./fake-ctx');
const {CountinghouseError} = require('countinghouse/lib/countinghouse-error');
const clock = require('../lib/clock');
const issuesById = require('../handlers/sentryService/issuesById');
const recentIssues = require('../handlers/sentryService/recentIssues');

const Ajv2020 = require(require.resolve('ajv/dist/2020', {paths: [path.dirname(require.resolve('countinghouse/package.json'))]}));
const schema = require('../schema.json');
const ajv = new Ajv2020({allErrors: true, strict: false});
const validOutput = ajv.compile(schema.sentryService.issuesById.output);
const validInput = ajv.compile(schema.sentryService.issuesById.input);
const assertSchema = (output) => assert.ok(validOutput(output), JSON.stringify(validOutput.errors));

const ORG = 'acme-example';
const SETTINGS = {sentryOrg: ORG};
const T0 = Date.parse('2026-12-01T12:00:00Z');
const US = 'https://us.sentry.io';
const FIRST = '2026-09-14T08:15:30.250000Z';
const LAST = '2026-12-01T10:00:00Z';

const orgs = (list) => result({organizations: list, hasMore: false, nextCursor: null});
const ownOrg = {slug: ORG, regionUrl: US, webUrl: `https://${ORG}.sentry.io`};
// get_issue_details' answer, with the keys Sentry's server gives (the key names and value types of 16 real answers, read
// 2026-12-16; no values): fields this module doesn't read included, with values that must never leave
const details = (id, over = {}, issueOver = {}) => result({
  issue: {shortId: id, title: `Fixture error ${id}`, culprit: 'app.handler', firstSeen: FIRST, lastSeen: LAST, occurrences: 41, usersImpacted: 7,
    status: 'unresolved', substatus: 'ongoing', assignedTo: null, issueType: 'error', issueCategory: 'error', platform: 'node', project: 'ch-e2e-api',
    url: `https://${ORG}.sentry.invalid/issues/${id}`, location: 'a place in the code', queryPattern: 'a query', seerActionability: 'seer-low', ...issueOver},
  event: {id: 'f'.repeat(32), type: 'error', occurredAt: LAST, platform: 'node', message: null,
    tags: [{key: 'environment', value: 'test'}, {key: 'level', value: 'error'}],
    user: {geo: {city: 'Nowhere', region: 'Fixture', countryCode: 'ZZ'}, email: null, id: null},
    contexts: {trace: {trace_id: 'a'.repeat(32), span_id: 'b'.repeat(16), status: 'unknown'}},
    exceptions: [{type: 'Error', value: 'fixture', module: null, mechanism: null,
      stacktrace: {frames: [{filename: 'src/app.js', function: 'main', lineNo: 12, inApp: true}, {filename: 'node:internal', function: 'run', lineNo: 1, inApp: false},
        {filename: 'src/lib.js', function: 'fail', lineNo: 40, inApp: true}]}}]},
  externalIssues: null, codeLocation: null, aiConversations: null, ...over});
const byId = (over = {}) => (args) => (typeof over[args.issueId] === 'function' ? over[args.issueId](args) : over[args.issueId] || details(args.issueId));
const routes = (over = {}) => ({find_organizations: orgs([ownOrg]), get_issue_details: byId(), ...over});
const KEYS = ['assignedTo', 'assigneeWithheld', 'count', 'culprit', 'firstSeen', 'frames', 'lastSeen', 'level', 'link', 'project', 'releaseCommit', 'shortId', 'status', 'title', 'users'];
// Sentry's server's own words for a 404, as lib/remote.js reads them (WRITTEN, the first form)
const NOT_FOUND = '**Error**\n\nThere was an HTTP 404 error with your request to the Sentry API.\n\nThe issue was not found.';

test.beforeEach(() => { clock.now = () => T0; });
test.afterEach(() => { clock.now = () => Date.now(); });

test('the input: 1 to 10 different short ids, and notAfter as a time; anything else is refused before any call', async () => {
  const bad = [undefined, null, {}, {shortIds: []}, {shortIds: 'CH-1'}, {shortIds: Array.from({length: 11}, (_, n) => `CH-${n + 1}`)},
    {shortIds: ['ch-1']}, {shortIds: [`https://${ORG}.sentry.io/issues/CH-1`]}, {shortIds: ['CH']}, {shortIds: ['CH-1', 'CH-1']}, {shortIds: [1]},
    {shortIds: ['CH-1'], notAfter: -1}, {shortIds: ['CH-1'], notAfter: 1.5}, {shortIds: ['CH-1'], notAfter: '1'}];
  for (const input of bad) {
    const ctx = fakeCtx(routes(), {settings: SETTINGS});
    await assert.rejects(issuesById(input, ctx), (e) => e.code === 'INPUT_REJECTED', JSON.stringify(input));
    assert.strictEqual(ctx.calls.length, 0, JSON.stringify(input));
  }
  // the schema says the same
  assert.ok(validInput({shortIds: ['CH-1'], notAfter: 0}));
  assert.ok(validInput({shortIds: Array.from({length: 10}, (_, n) => `CH-${n + 1}`)}));
  for (const input of [{}, {shortIds: []}, {shortIds: ['ch-1']}, {shortIds: ['CH-1', 'CH-1']}, {shortIds: ['CH-1'], days: 1}]) assert.ok(!validInput(input), JSON.stringify(input));
});

test('the org check comes first, as recentIssues\', and its refusals are recentIssues\' word for word', async () => {
  const ok = fakeCtx(routes(), {settings: SETTINGS});
  await issuesById({shortIds: ['CH-1']}, ok);
  assert.deepStrictEqual(ok.calls.map((c) => c.tool), ['find_organizations', 'get_issue_details']);
  assert.deepStrictEqual(ok.calls[0].args, {query: ORG});
  assert.deepStrictEqual(ok.calls[1].args, {organizationSlug: ORG, regionUrl: US, issueId: 'CH-1'});
  const cases = {
    'EU region': [SETTINGS, {find_organizations: orgs([{...ownOrg, regionUrl: 'https://de.sentry.io'}])}],
    'unset, no org seen': [{}, {find_organizations: orgs([])}],
    'unset, two orgs': [{}, {find_organizations: orgs([ownOrg, {...ownOrg, slug: 'other-example', webUrl: 'https://other-example.sentry.io'}])}],
    'a key Sentry does not accept': [SETTINGS, {find_organizations: refused('**Access Token Rejected**\nThe token was rejected.')}],
    'a key without a scope': [SETTINGS, {find_organizations: refused('**Missing Permission**\nscope')}],
    'the rate limit': [SETTINGS, {find_organizations: refused('**Rate Limited**\nlater')}],
    'the runtime\'s timeout': [SETTINGS, {find_organizations: new CountinghouseError('REMOTE_TIMEOUT', 'timed out')}]
  };
  for (const [what, [settings, over]] of Object.entries(cases)) {
    const mine = fakeCtx(routes(over), {settings});
    const theirs = fakeCtx({search_issues: result({issues: []}), ...routes(over)}, {settings});
    const a = await issuesById({shortIds: ['CH-1']}, mine).then(() => null, (e) => e);
    const b = await recentIssues({projects: ['ch-e2e-api'], days: 14}, theirs).then(() => null, (e) => e);
    assert.ok(a != null && b != null, what);
    assert.deepStrictEqual([a.code, a.message, {...a.details}], [b.code, b.message, {...b.details}], what);
    assert.deepStrictEqual(mine.calls.map((c) => c.tool), ['find_organizations'], what);
  }
  // unset: the only org the key sees is read
  const one = fakeCtx(routes(), {});
  const r = await issuesById({shortIds: ['CH-1']}, one);
  assert.deepStrictEqual(one.calls[0].args, {});
  assert.strictEqual(r.output.org, ORG);
  // a sentryOrg that isn't a slug is refused before any call
  const badSetting = fakeCtx(routes(), {settings: {sentryOrg: 'Acme Example'}});
  await assert.rejects(issuesById({shortIds: ['CH-1']}, badSetting), (e) => e.code === 'SETTING_REJECTED');
  assert.strictEqual(badSetting.calls.length, 0);
});

test('each issue: recentIssues\' fields and its status, the link rebuilt; count and users null; nothing else leaves', async () => {
  const ctx = fakeCtx(routes({get_issue_details: byId({'CH-2': details('CH-2', {}, {status: 'resolved', assignedTo: 'ch-e2e-dev', project: 'ch-e2e-web'})})}), {settings: SETTINGS});
  const r = await issuesById({shortIds: ['CH-1', 'CH-2']}, ctx);
  assert.deepStrictEqual(Object.keys(r.output).sort(), ['coverage', 'issues', 'org']);
  for (const i of r.output.issues) assert.deepStrictEqual(Object.keys(i).sort(), KEYS);
  assert.deepStrictEqual(r.output.issues[1], {shortId: 'CH-2', project: 'ch-e2e-web', link: `https://${ORG}.sentry.io/issues/CH-2`, title: 'Fixture error CH-2',
    culprit: 'app.handler', count: null, users: null, firstSeen: FIRST, lastSeen: LAST, assignedTo: 'ch-e2e-dev', assigneeWithheld: false, level: 'error', status: 'resolved',
    releaseCommit: null, frames: [{file: 'src/lib.js', function: 'fail', line: 40}, {file: 'src/app.js', function: 'main', line: 12}]});
  assert.deepStrictEqual(r.output.coverage, {asked: 2, calls: 3, deadlineHit: false, notChecked: []});
  assertSchema(r.output);
  const text = JSON.stringify(r.output);
  for (const s of ['sentry.invalid', 'a place in the code', 'a query', 'seer', 'Nowhere', 'environment', 'ongoing', 'node:internal', '"41"', ':41', ':7,']) assert.ok(!text.includes(s), s);
});

test('the release commit, from the event\'s one release tag, as recentIssues reads it', async () => {
  const sha = 'c'.repeat(40);
  const ctx = fakeCtx(routes({get_issue_details: byId({'CH-1': details('CH-1', {event: {...details('CH-1').structuredContent.event,
    tags: [{key: 'level', value: 'warning'}, {key: 'release', value: sha}]}})})}), {settings: SETTINGS});
  const r = await issuesById({shortIds: ['CH-1']}, ctx);
  assert.strictEqual(r.output.issues[0].releaseCommit, sha);
  assert.strictEqual(r.output.issues[0].level, 'warning');
});

test('in the order asked, whatever order the answers come in; at most 3 details at once', async () => {
  let open = 0;
  let most = 0;
  const ids = ['CH-5', 'CH-1', 'CH-9', 'CH-3', 'CH-7'];
  const wait = {'CH-5': 30, 'CH-1': 1, 'CH-9': 20, 'CH-3': 5, 'CH-7': 1};
  const slow = async (args) => {
    open++; most = Math.max(most, open);
    await new Promise((res) => setTimeout(res, wait[args.issueId]));
    open--;
    return details(args.issueId);
  };
  const r = await issuesById({shortIds: ids}, fakeCtx(routes({get_issue_details: slow}), {settings: SETTINGS}));
  assert.deepStrictEqual(r.output.issues.map((i) => i.shortId), ids);
  assert.strictEqual(most, 3);
});

test('a 404 for an id is "Sentry found no such issue for this key" (the issue, or its latest event, isn\'t there for the key); other refusals and failures as recentIssues names them', async () => {
  const over = {
    'CH-2': refused(NOT_FOUND),
    'CH-3': refused('**Missing Permission**\nscope'),
    'CH-4': refused('**Rate Limited**\nlater'),
    'CH-5': refused('something else'),
    'CH-6': () => { throw new CountinghouseError('REMOTE_TIMEOUT', 'timed out'); }
  };
  const ctx = fakeCtx(routes({get_issue_details: byId(over)}), {settings: SETTINGS});
  const r = await issuesById({shortIds: ['CH-1', 'CH-2', 'CH-3', 'CH-4', 'CH-5', 'CH-6']}, ctx);
  assert.deepStrictEqual(r.output.issues.map((i) => i.shortId), ['CH-1']);
  assert.deepStrictEqual(r.output.coverage.notChecked, [
    {shortId: 'CH-2', what: 'Sentry found no such issue for this key'},
    {shortId: 'CH-3', what: 'Sentry refused its details (scope)'},
    {shortId: 'CH-4', what: 'Sentry refused its details (rate)'},
    {shortId: 'CH-5', what: 'Sentry refused its details (unknown)'},
    {shortId: 'CH-6', what: 'its details couldn\'t be read'}]);
  assert.strictEqual(r.output.coverage.asked, 6);
  assertSchema(r.output);
});

test('an answer for a different issue, or one this module can\'t read, is not checked, and said', async () => {
  const base = details('CH-1').structuredContent;
  const over = {
    'CH-2': details('CH-2', {}, {shortId: 'CH-99'}),
    'CH-3': result({...base, issue: null}),
    'CH-4': details('CH-4', {}, {firstSeen: 'yesterday'}),
    'CH-5': details('CH-5', {event: {...base.event, tags: [{key: 'environment', value: 'test'}]}}),
    'CH-6': details('CH-6', {}, {project: 'Not A Slug'}),
    'CH-7': details('CH-7', {}, {status: 'Resolved, by someone'}),
    'CH-8': details('CH-8', {}, {lastSeen: 3}),
    'CH-9': details('CH-9', {}, {title: 'x'.repeat(1001)})
  };
  const r = await issuesById({shortIds: Object.keys(over)}, fakeCtx(routes({get_issue_details: byId(over)}), {settings: SETTINGS}));
  assert.deepStrictEqual(r.output.issues, []);
  assert.deepStrictEqual(r.output.coverage.notChecked, [
    {shortId: 'CH-2', what: 'Sentry\'s answer was for a different issue'},
    {shortId: 'CH-3', what: 'an answer this module can\'t read'},
    {shortId: 'CH-4', what: 'an answer this module can\'t read'},
    {shortId: 'CH-5', what: 'its level couldn\'t be read'},
    {shortId: 'CH-6', what: 'a field this module can\'t read'},
    {shortId: 'CH-7', what: 'a field this module can\'t read'},
    {shortId: 'CH-8', what: 'a field this module can\'t read'},
    {shortId: 'CH-9', what: 'a field this module can\'t read'}]);
  assertSchema(r.output);
});

// The assignee: a plain string, or the name of the object Sentry's REST API documents ({type, id, name, email}, user or
// team). Never an email, nor a name that is one (Sentry fills a user's name with the email when none is set). Any other
// form is withheld: the issue stays, assignedTo null and assigneeWithheld true, so a caller can say an assignee exists
// that can't be shown.
test('the assignee: a name or the user\'s or team\'s name, never an email; any other form is withheld and the issue kept', async () => {
  const forms = {
    'CH-1': [null, null, false],
    'CH-2': ['ch-e2e-dev', 'ch-e2e-dev', false],
    'CH-3': [{type: 'user', id: '1', name: 'Fixture Dev', email: 'dev@example.invalid'}, 'Fixture Dev', false],
    'CH-4': [{type: 'team', id: '2', name: 'ch-e2e-team'}, 'ch-e2e-team', false],
    'CH-5': [{type: 'user', id: '1', name: 'dev@example.invalid', email: 'dev@example.invalid'}, null, true],
    'CH-6': ['dev@example.invalid', null, true],
    'CH-7': ['user:dev@example.invalid', null, true],
    'CH-8': [{type: 'robot', id: '3', name: 'ch-e2e-bot'}, null, true],
    'CH-9': [{name: 'Fixture Dev'}, null, true],
    'CH-10': [{type: 'user', id: '1', email: 'dev@example.invalid'}, null, true]
  };
  const over = Object.fromEntries(Object.entries(forms).map(([id, [v]]) => [id, details(id, {}, {assignedTo: v})]));
  const r = await issuesById({shortIds: Object.keys(forms)}, fakeCtx(routes({get_issue_details: byId(over)}), {settings: SETTINGS}));
  assert.deepStrictEqual(r.output.coverage.notChecked, []);
  assert.deepStrictEqual(r.output.issues.map((i) => [i.shortId, i.assignedTo, i.assigneeWithheld]),
    Object.entries(forms).map(([id, [, shown, withheld]]) => [id, shown, withheld]));
  assertSchema(r.output);
  assert.ok(!JSON.stringify(r.output).includes('@'), 'no email leaves');
  // the other unreadable forms: too long, another type, the key missing
  const more = {'CH-1': 'x'.repeat(201), 'CH-2': 7, 'CH-3': {type: 'user', name: 'x'.repeat(201)}, 'CH-4': [], 'CH-5': '',
    // (an id written as a type and a value, as Sentry's API takes an assignee: never shown as a name)
    'CH-7': 'user:12345', 'CH-8': 'team:4567', 'CH-9': {type: 'team', id: '2'}, 'CH-10': {type: 'user', id: '1', name: ''}};
  const over2 = Object.fromEntries(Object.entries(more).map(([id, v]) => [id, details(id, {}, {assignedTo: v})]));
  const noKey = details('CH-6'); delete noKey.structuredContent.issue.assignedTo; over2['CH-6'] = noKey;
  const r2 = await issuesById({shortIds: Object.keys(over2)}, fakeCtx(routes({get_issue_details: byId(over2)}), {settings: SETTINGS}));
  assert.deepStrictEqual(r2.output.issues.map((i) => [i.shortId, i.assignedTo, i.assigneeWithheld]), Object.keys(over2).map((id) => [id, null, true]));
  assertSchema(r2.output);
  // (the edge: 200 characters is shown, 201 is withheld above)
  const edge = details('CH-1', {}, {assignedTo: 'x'.repeat(200)});
  const r3 = await issuesById({shortIds: ['CH-1']}, fakeCtx(routes({get_issue_details: byId({'CH-1': edge})}), {settings: SETTINGS}));
  assert.deepStrictEqual([r3.output.issues[0].assignedTo, r3.output.issues[0].assigneeWithheld], ['x'.repeat(200), false]);
  // (the schema refuses an "@" in a shown assignee too: a second guard at the runtime's own output check)
  assert.ok(!validOutput({...r3.output, issues: [{...r3.output.issues[0], assignedTo: 'dev@example.invalid'}]}));
});

test('past notAfter: no call starts; each id not read is listed, and the count of calls is said', async () => {
  // already past, with the setting: no call at all
  const none = fakeCtx(routes(), {settings: SETTINGS});
  const r0 = await issuesById({shortIds: ['CH-1', 'CH-2'], notAfter: T0 - 1}, none);
  assert.strictEqual(none.calls.length, 0);
  assert.deepStrictEqual(r0.output.issues, []);
  assert.deepStrictEqual(r0.output.coverage, {asked: 2, calls: 0, deadlineHit: true,
    notChecked: [{shortId: 'CH-1', what: 'not read before the cutoff'}, {shortId: 'CH-2', what: 'not read before the cutoff'}]});
  assertSchema(r0.output);
  // between details: the ones started finish, the rest are listed
  let t = T0;
  clock.now = () => t;
  const ctx = fakeCtx(routes({get_issue_details: (args) => { t = T0 + 1001; return details(args.issueId); }}), {settings: SETTINGS});
  const r = await issuesById({shortIds: ['CH-1', 'CH-2', 'CH-3', 'CH-4'], notAfter: T0 + 1000}, ctx);
  // (the first call moves the clock past notAfter as it is made, before the other two readers start: each must look)
  assert.deepStrictEqual(ctx.calls.map((c) => c.tool), ['find_organizations', 'get_issue_details']);
  assert.deepStrictEqual(r.output.issues.map((i) => i.shortId), ['CH-1']);
  assert.deepStrictEqual(r.output.coverage, {asked: 4, calls: 2, deadlineHit: true,
    notChecked: ['CH-2', 'CH-3', 'CH-4'].map((shortId) => ({shortId, what: 'not read before the cutoff'}))});
});

test('the manifest offers the action, and the module calls no tool it didn\'t before', () => {
  const api = require('../api.json');
  const names = api.device.serviceList['urn:ch-packs:serviceID:sentryService'].actionList.map((a) => a.name);
  assert.deepStrictEqual(names, ['recentIssues', 'issuesById']);
  assert.deepStrictEqual(Object.keys(require('../lib/remote').TOOLS).sort(), ['find_organizations', 'get_issue_details', 'search_issues']);
});
