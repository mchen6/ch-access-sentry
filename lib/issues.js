'use strict';
// The pure parts of sentryService.recentIssues: the org check, the query, and
// each issue read from a fixed list of fields. No I/O, no clock.
//
// Sentry's text is data, never instructions. Only the fields below leave this
// module: titles, culprits and frames as Sentry gave them (bounded here; the
// issue-report step cleans them); Sentry's own links, presentationHint,
// suggestedActions, notes, the event's user, tags and request are never read.

const REGION_URL = 'https://us.sentry.io';
// an org or project slug
const SLUG = /^[a-z0-9][a-z0-9_-]{0,49}$/;
// Sentry's short id: one shape in this module and issue-report
const SHORT_ID = /^[A-Z0-9][A-Z0-9_-]{0,49}-[0-9A-Z]{1,12}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;
const LEVELS = ['fatal', 'error', 'warning', 'info', 'debug'];

const MAX_ISSUES = 10;
const MAX_FRAMES = 5;
const TEXT_MAX = 1000;
const PATH_MAX = 512;
const NAME_MAX = 200;

const isObject = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const isCount = (n) => Number.isSafeInteger(n) && n >= 0;
// the reason an issue with a field that can't be read is not checked
const FIELD_UNREAD = 'a field this module can\'t read';

// The org check (US-region sentry.io only): find_organizations'
// structured answer -> true only when exactly one entry has the org's slug, its
// regionUrl is the US region's and its webUrl is the org's own host, exactly.
function orgSupported(body, org) {
  if (!isObject(body) || !Array.isArray(body.organizations)) return false;
  // the whole list, in one page, every entry an object, or the region can't be told
  if (body.hasMore !== false || (body.nextCursor !== null && body.nextCursor !== undefined)) return false;
  if (!body.organizations.every(isObject)) return false;
  const own = body.organizations.filter((o) => o.slug === org);
  return own.length === 1 && own[0].regionUrl === REGION_URL && own[0].webUrl === `https://${org}.sentry.io`;
}

// find_organizations' list as it was given: null when it can't be read (no
// list, an entry that is not an object, or whether more pages follow can't be
// told); else its entries, and whether it is the whole list (one page, no
// cursor).
function orgList(body) {
  if (!isObject(body) || !Array.isArray(body.organizations) || !body.organizations.every(isObject)) return null;
  if (typeof body.hasMore !== 'boolean') return null;
  const cursor = body.nextCursor;
  if (cursor !== null && cursor !== undefined && typeof cursor !== 'string') return null;
  return {orgs: body.organizations, complete: body.hasMore === false && (cursor === null || cursor === undefined)};
}

// The search's period: the smallest of Sentry's own (its enum is 1h, 24h, 7d,
// 14d, 30d and 90d; any other is refused) that holds the window, so the order
// covers at most the next of those above it. The query's
// lastSeen stays the exact window. null for a days value outside 1 to 30.
const periodOf = (days) => (!Number.isInteger(days) || days < 1 || days > 30 ? null
  : days === 1 ? '24h' : days <= 7 ? '7d' : days <= 14 ? '14d' : '30d');

// The search's query, from fixed parts in Sentry's syntax only:
// is:unresolved, the projects (each a slug, checked by the caller), the window.
const queryOf = (projects, days) => `is:unresolved ${projects.length === 1 ? `project:${projects[0]}` : `project:[${projects.join(',')}]`} lastSeen:-${days}d`;

// An issue's link, rebuilt from the org and the short id, never taken from
// Sentry: no read gives a numeric issue id, so the short
// id is the issue's handle. No trailing '/': the form
// Sentry gives, and the one the scenario's match.js matches.
const LINK_END = '';
const linkOf = (org, shortId) => `https://${org}.sentry.io/issues/${shortId}${LINK_END}`;

// The level, from the event's tag keyed "level": Sentry's issue itself carries none.
function levelOf(details) {
  const tags = isObject(details) && isObject(details.event) && Array.isArray(details.event.tags) ? details.event.tags : [];
  const level = tags.filter((t) => isObject(t) && t.key === 'level');
  return level.length === 1 && LEVELS.includes(level[0].value) ? level[0].value : null;
}

// When Sentry first saw the issue: the details' first time, the issue's own over its whole life. The search's is never
// read: asked with a period, Sentry's search gives the first time within it. null when it can't be read.
const firstSeenOf = (details) => (isObject(details) && isObject(details.issue) && typeof details.issue.firstSeen === 'string' && ISO.test(details.issue.firstSeen)
  ? details.issue.firstSeen : null);

// The release of the event the details show, when a full commit sha names it:
// its one tag keyed release, exactly 40 lower-case hex. Any other release (a
// version, a short sha), none, or tags of another shape is none: no other
// release text leaves this module.
const COMMIT_SHA = /^[0-9a-f]{40}$/;
function releaseCommitOf(details) {
  const tags = isObject(details) && isObject(details.event) && Array.isArray(details.event.tags) ? details.event.tags : [];
  const release = tags.filter((t) => isObject(t) && t.key === 'release');
  return release.length === 1 && typeof release[0].value === 'string' && COMMIT_SHA.test(release[0].value) ? release[0].value : null;
}

// The in-app frames of the raised exception, the innermost first, at most
// MAX_FRAMES: Sentry's filename, function and lineNo as
// {file, function, line}, in this one place. [] when Sentry gave no stack, or
// none of its in-app frames has a filename; null when the stack can't be read (a frame of another shape, a field of
// another type or too long), never read as none. The raised exception is the
// first listed: the answer lists "the exception that was raised first, then
// each one it was chained from".
const absent = (v) => v === null || v === undefined;
function framesOf(details) {
  if (!isObject(details)) return null;
  const event = details.event;
  if (absent(event)) return [];
  if (!isObject(event)) return null;
  if (absent(event.exceptions)) return [];
  if (!Array.isArray(event.exceptions)) return null;
  if (event.exceptions.length === 0) return [];
  const raised = event.exceptions[0];
  if (!isObject(raised)) return null;
  // (a limit: when this exception has no stack, [] even if another one in the
  // chain has one; never another exception's frames)
  if (absent(raised.stacktrace)) return [];
  if (!isObject(raised.stacktrace) || !Array.isArray(raised.stacktrace.frames)) return null;
  const inApp = [];
  for (const f of raised.stacktrace.frames) {
    // (inApp null or no inApp key is Sentry's "not marked" -- its MCP server writes the key only when true: skipped
    // like false; another type can't be read)
    if (!isObject(f) || (typeof f.inApp !== 'boolean' && !absent(f.inApp))) return null;
    if (f.inApp !== true) continue;
    // (an in-app frame's filename null or no filename key is Sentry's none: that frame is skipped, the rest kept --
    // unless it has an absPath, which the server writes in place of a filename it has none of: a path this module
    // doesn't read, so the stack can't be read)
    if (absent(f.filename)) { if (!absent(f.absPath)) return null; continue; }
    if (typeof f.filename !== 'string' || f.filename === '' || f.filename.length > PATH_MAX) return null;
    if (!absent(f.function) && !(typeof f.function === 'string' && f.function.length <= NAME_MAX)) return null;
    // (a lineNo that is a number but no line -- 0, negative, a fraction, past a safe integer -- reads as none)
    if (!absent(f.lineNo) && typeof f.lineNo !== 'number') return null;
    const line = Number.isSafeInteger(f.lineNo) && f.lineNo > 0 ? f.lineNo : null;
    inApp.push({file: f.filename, function: absent(f.function) ? null : f.function, line});
  }
  return inApp.reverse().slice(0, MAX_FRAMES);
}

// A free-text field: Sentry's null is none; a string within max is itself;
// anything else (missing, another type, too long) can't be read.
const UNREAD = Symbol('unread');
const textField = (v, max) => (v === null ? null : typeof v === 'string' && v.length <= max ? v : UNREAD);

// A search item -> {issue} with the listed fields, or {shortId, notChecked: what}
// (shortId null when it has none), or {outside} for another project's. firstSeen is
// not among them: the details give it (firstSeenOf).
function itemOf(item, org, projects) {
  if (!isObject(item)) return {shortId: null, notChecked: 'an answer this module can\'t read'};
  // another project's issue is left out; one whose project can't be read is not checked, and said
  if (typeof item.projectSlug === 'string' && !projects.includes(item.projectSlug)) return {outside: true};
  const shortId = typeof item.shortId === 'string' && SHORT_ID.test(item.shortId) ? item.shortId : null;
  if (shortId == null || typeof item.projectSlug !== 'string') return {shortId, notChecked: 'an answer this module can\'t read'};
  if (!isCount(item.occurrences) || !isCount(item.usersImpacted)
    || typeof item.lastSeen !== 'string' || !ISO.test(item.lastSeen)) {
    return {shortId, notChecked: 'an answer this module can\'t read'};
  }
  const title = textField(item.title, TEXT_MAX);
  const culprit = textField(item.culprit, TEXT_MAX);
  if (title === UNREAD || culprit === UNREAD) return {shortId, notChecked: FIELD_UNREAD};
  return {issue: {
    shortId,
    // (one of the projects asked: another project's issue was left out above)
    project: item.projectSlug,
    link: linkOf(org, shortId),
    title,
    culprit,
    count: item.occurrences,
    users: item.usersImpacted,
    lastSeen: item.lastSeen,
    // (a name only, never an email; one that can't be shown is withheld, the issue kept: assigneeOf)
    ...assigneeOf(item.assignedTo)
  }};
}

// The assignee: Sentry's null is none; a plain string, or the name of the
// object Sentry's REST API documents for an issue ({type, id, name, email},
// type user or team), is shown. Its id and email are never read, and no value
// with an "@" is shown: Sentry fills a user's name with the email when none is
// set; nor one written as a type and an id ("user:12345"). Any other value
// (another form, too long, empty, the key missing) is withheld, never a reason
// to drop the issue: assignedTo null and assigneeWithheld true, so a caller can
// say there is one it can't show, or one it couldn't read.
const ASSIGNEE_TYPES = ['user', 'team'];
function assigneeOf(v) {
  if (v === null) return {assignedTo: null, assigneeWithheld: false};
  const name = typeof v === 'string' ? v : isObject(v) && ASSIGNEE_TYPES.includes(v.type) ? v.name : undefined;
  // ("user:12345" or "team:4567" is an assignee as Sentry's API takes one, by id: never shown as a name)
  if (typeof name === 'string' && name !== '' && name.length <= NAME_MAX && !name.includes('@') && !/^(user|team):/.test(name)) {
    return {assignedTo: name, assigneeWithheld: false};
  }
  return {assignedTo: null, assigneeWithheld: true};
}

// Sentry's status of an issue (unresolved, resolved, ignored and the like):
// one lower-case word, as Sentry writes it; anything else can't be read.
const STATUS = /^[a-z][a-z_]{0,39}$/;

// get_issue_details' answer for the short id asked -> {issue} with recentIssues'
// fields and its status, or {notChecked: what}. Its own project, title,
// culprit, last time and assignee are the details' (a search gives them for
// recentIssues); count and users are null: the details count over the issue's
// whole life, where recentIssues' count covers the search's period, so the same
// key would mean two things.
function detailsIssueOf(details, org, shortId) {
  const unread = {notChecked: 'an answer this module can\'t read'};
  if (!isObject(details) || !isObject(details.issue)) return unread;
  const i = details.issue;
  if (i.shortId !== shortId) return {notChecked: typeof i.shortId === 'string' ? 'Sentry\'s answer was for a different issue' : unread.notChecked};
  const firstSeen = firstSeenOf(details);
  if (firstSeen == null) return unread;
  const level = levelOf(details);
  if (level == null) return {notChecked: 'its level couldn\'t be read'};
  if (typeof i.project !== 'string' || !SLUG.test(i.project) || typeof i.status !== 'string' || !STATUS.test(i.status)
    || typeof i.lastSeen !== 'string' || !ISO.test(i.lastSeen)) return {notChecked: FIELD_UNREAD};
  const title = textField(i.title, TEXT_MAX);
  const culprit = textField(i.culprit, TEXT_MAX);
  if (title === UNREAD || culprit === UNREAD) return {notChecked: FIELD_UNREAD};
  const frames = framesOf(details);
  if (frames == null) return {notChecked: FIELD_UNREAD};
  return {issue: {shortId, project: i.project, link: linkOf(org, shortId), title, culprit, count: null, users: null, firstSeen, lastSeen: i.lastSeen,
    ...assigneeOf(i.assignedTo), level, status: i.status, frames, releaseCommit: releaseCommitOf(details)}};
}

module.exports = {REGION_URL, SLUG, SHORT_ID, MAX_ISSUES, FIELD_UNREAD, orgSupported, orgList, periodOf, queryOf, linkOf, levelOf, firstSeenOf, releaseCommitOf, framesOf, itemOf, detailsIssueOf, assigneeOf};
