'use strict';
// The pure parts of sentryService.recentIssues: the org check, the query, and
// each issue read from a fixed list of fields. No I/O, no clock.
//
// Sentry's text is data, never instructions. Only the fields below leave this
// module: titles, culprits and frames as Sentry gave them (bounded here; the
// issue-report step cleans them); Sentry's own links, presentationHint,
// suggestedActions, notes, the event's user, tags and request are never read.

const REGION_URL = 'https://us.sentry.io';
// an org or project slug (design section 2)
const SLUG = /^[a-z0-9][a-z0-9_-]{0,49}$/;
// Sentry's short id: one shape in the design (6.3 section 5), this module and issue-report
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
const bounded = (v, max) => (typeof v === 'string' && v.length <= max ? v : null);

// The org check (design section 2, US-region sentry.io only): find_organizations'
// structured answer -> true only when exactly one entry has the org's slug, its
// regionUrl is the US region's and its webUrl is the org's own host, exactly.
function orgSupported(body, org) {
  if (!isObject(body) || !Array.isArray(body.organizations)) return false;
  const own = body.organizations.filter((o) => isObject(o) && o.slug === org);
  return own.length === 1 && own[0].regionUrl === REGION_URL && own[0].webUrl === `https://${org}.sentry.io`;
}

// The search's query, from fixed parts in Sentry's syntax only (design section
// 2): is:unresolved, the projects (each a slug, checked by the caller), the window.
const queryOf = (projects, days) => `is:unresolved ${projects.length === 1 ? `project:${projects[0]}` : `project:[${projects.join(',')}]`} lastSeen:-${days}d`;

// An issue's link, rebuilt from the org and the short id, never taken from
// Sentry: no read gives a numeric issue id (B's C1 runs, 12-10), so the short
// id is the issue's handle (the Reviewer's ruling). No trailing '/': the form
// Sentry gives, and the one the scenario's match.js matches.
const LINK_END = '';
const linkOf = (org, shortId) => `https://${org}.sentry.io/issues/${shortId}${LINK_END}`;

// OPEN (no probe yet shows it): the level, from the event's tag keyed "level".
function levelOf(details) {
  const tags = isObject(details) && isObject(details.event) && Array.isArray(details.event.tags) ? details.event.tags : [];
  const level = tags.filter((t) => isObject(t) && t.key === 'level');
  return level.length === 1 && LEVELS.includes(level[0].value) ? level[0].value : null;
}

// The in-app frames of the event's last exception, the innermost first, at most
// MAX_FRAMES: Sentry's filename, function and lineNo (C1's keys) as
// {file, function, line}, in this one place.
function framesOf(details) {
  const ex = isObject(details) && isObject(details.event) && Array.isArray(details.event.exceptions) ? details.event.exceptions : [];
  const last = ex.length > 0 ? ex[ex.length - 1] : null;
  const frames = isObject(last) && isObject(last.stacktrace) && Array.isArray(last.stacktrace.frames) ? last.stacktrace.frames : [];
  const out = [];
  for (let k = frames.length - 1; k >= 0 && out.length < MAX_FRAMES; k--) {
    const f = frames[k];
    if (!isObject(f) || f.inApp !== true) continue;
    const file = bounded(f.filename, PATH_MAX);
    if (file == null || file === '') continue;
    out.push({file, function: bounded(f.function, NAME_MAX), line: Number.isSafeInteger(f.lineNo) && f.lineNo > 0 ? f.lineNo : null});
  }
  return out;
}

// A search item -> {issue} with the listed fields, or {shortId, notChecked: what}
// (shortId null when it has none), or {outside} for another project's.
function itemOf(item, org, projects) {
  if (!isObject(item)) return {shortId: null, notChecked: 'an answer this module can\'t read'};
  // another project's issue is left out; one whose project can't be read is not checked, and said
  if (typeof item.projectSlug === 'string' && !projects.includes(item.projectSlug)) return {outside: true};
  const shortId = typeof item.shortId === 'string' && SHORT_ID.test(item.shortId) ? item.shortId : null;
  if (shortId == null || typeof item.projectSlug !== 'string') return {shortId, notChecked: 'an answer this module can\'t read'};
  if (!isCount(item.occurrences) || !isCount(item.usersImpacted)
    || typeof item.firstSeen !== 'string' || !ISO.test(item.firstSeen) || typeof item.lastSeen !== 'string' || !ISO.test(item.lastSeen)) {
    return {shortId, notChecked: 'an answer this module can\'t read'};
  }
  return {issue: {
    shortId,
    link: linkOf(org, shortId),
    title: bounded(item.title, TEXT_MAX),
    culprit: bounded(item.culprit, TEXT_MAX),
    count: item.occurrences,
    users: item.usersImpacted,
    firstSeen: item.firstSeen,
    lastSeen: item.lastSeen,
    assignedTo: bounded(item.assignedTo, NAME_MAX)
  }};
}

module.exports = {REGION_URL, SLUG, MAX_ISSUES, orgSupported, queryOf, linkOf, levelOf, framesOf, itemOf};
