'use strict';
// ch-access-sentry/sentryService.recentIssues: {projects, days, notAfter?} ->
// {org, window, issues, more, coverage}: org, window, issues and coverage the shape ch-step-issue-report's assemble
// takes (more: Sentry's search gave more than 10, the rest not read): the org's unresolved issues last seen in the window, in the projects
// asked, at most 10, each with the listed fields, its level and its in-app frames.
//
// The org is the sentryOrg setting's; with the setting unset (absent), the
// only organization the token sees: find_organizations with no argument lists
// them, and that answer is also the org check, so the calls are as many.
// None seen, several, or a list with more pages: a refusal, and nothing more
// is read (several: at most ORGS_SHOWN slug-shaped names, the rest counted).
//
// Calls, at most 12: find_organizations (the org check, first, and nothing
// else is read when it fails), one search_issues, then get_issue_details for
// each issue listed, DETAILS_AT_ONCE at a time, each started in the search's
// order while the clock is at or before notAfter.
const remote = require('../../lib/remote');
const clock = require('../../lib/clock');
const {REGION_URL, SLUG, MAX_ISSUES, FIELD_UNREAD, periodOf, queryOf, levelOf, firstSeenOf, releaseCommitOf, framesOf, itemOf} = require('../../lib/issues');
const {NOTHING_READ, checkOrg, settingOf, refused, ownTableError, runtimeFailure, remoteFailure} = require('../../lib/org');

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_PROJECTS = 3;
const MAX_DAYS = 30;
const DETAILS_AT_ONCE = 3;

const invalid = (ctx, message) => ctx.error('INPUT_REJECTED', message);

// A 401 to the search comes after Sentry listed the organization for the same
// key, so the key is good. Sentry gives it, with the same heading, to a user
// without the two-factor sign-in the organization requires, and to a member
// disabled over the plan's member limit; listing organizations checks neither.
const ACCOUNT_REFUSED = `${NOTHING_READ} Sentry accepted your key, but not for this organization. Check in Sentry that the user the key belongs to has two-factor sign-in on, if the organization requires it, and that their membership isn't disabled by the plan's member limit. If both are right, Sentry refused it for another reason.`;

// The refusal of a search Sentry answered with 400: what to check, never what is
// wrong. Sentry answers so when a project asked for doesn't exist or isn't one
// the key's user is a member of (a search that gives no project by id covers
// only those), and to a query it can't read. The names are the caller's own
// (each a slug, checked), never read from Sentry's answer.
function searchRefused(ctx, refusal, projects) {
  if (refusal.status === 401) return ctx.error('SENTRY_REFUSED', ACCOUNT_REFUSED, {class: remote.classOf(refusal)});
  if (refusal.status !== 400) return refused(ctx, refusal);
  const names = projects.map((p) => `\`${p}\``);
  const one = names.length === 1;
  const list = one ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  const check = one
    ? `Check the project asked for, ${list}: that this is the project's slug (the short name in its Sentry address, not its display name), and that the user your Sentry key belongs to is a member of it. If both are right, Sentry refused it for another reason.`
    : `Check the projects asked for, ${list}: that each is a project's slug (the short name in its Sentry address, not its display name), and that the user your Sentry key belongs to is a member of each. If all of that is right, Sentry refused it for another reason.`;
  return ctx.error('SENTRY_REFUSED', `${NOTHING_READ} Sentry refused the search. ${check}`, {class: remote.classOf(refusal)});
}

module.exports = async (input, ctx) => {
  const setting = settingOf(ctx);
  const pick = setting === undefined;
  let org = setting;
  const projects = input != null ? input.projects : undefined;
  if (!Array.isArray(projects) || projects.length < 1 || projects.length > MAX_PROJECTS || !projects.every((p) => typeof p === 'string' && SLUG.test(p))
    || new Set(projects).size !== projects.length) {
    throw invalid(ctx, `projects must be 1 to ${MAX_PROJECTS} different project slugs`);
  }
  const days = input.days;
  if (!(Number.isSafeInteger(days) && days >= 1 && days <= MAX_DAYS)) throw invalid(ctx, `days must be a whole number from 1 to ${MAX_DAYS}`);
  const notAfter = input.notAfter;
  if (notAfter !== undefined && !(Number.isSafeInteger(notAfter) && notAfter >= 0)) throw invalid(ctx, 'notAfter must be a time in ms');
  const late = () => notAfter !== undefined && clock.now() > notAfter;

  const to = clock.now();
  const window = {from: new Date(to - days * DAY_MS).toISOString(), to: new Date(to).toISOString()};
  let calls = 0;
  const read = (tool, args) => { calls++; return remote.request(ctx, tool, args); };
  const coverage = {issuesListed: 0, calls: 0, deadlineHit: false, notChecked: []};
  // more: Sentry's search gave more than 10 items, so only its first 10 were taken; never guessed, false with no search
  let more = false;
  const answer = (issues) => { coverage.calls = calls; return {output: {org, window, issues, more, coverage}}; };
  // (unset, the org check is the one call made even when late: the answer names its org, and the cutoff is said after it)
  if (late() && !pick) { coverage.deadlineHit = true; return answer([]); }

  // 1. the org check, before anything else (lib/org.js)
  org = await checkOrg(ctx, read, pick, org);
  if (late()) { coverage.deadlineHit = true; return answer([]); }

  // 2. one search: fixed parts only
  let s;
  try {
    s = await read('search_issues', {organizationSlug: org, regionUrl: REGION_URL, query: queryOf(projects, days), limit: MAX_ISSUES + 1, sort: 'freq', period: periodOf(days)});
  } catch (e) {
    throw runtimeFailure(e) ? remoteFailure(ctx, e) : e;
  }
  if (s.refused != null) throw searchRefused(ctx, s.refused, projects);
  if (!Array.isArray(s.body.issues)) throw ctx.error('REMOTE_ANSWER_INVALID', 'Sentry\'s search answered without a list of issues');
  more = s.body.issues.length > MAX_ISSUES;
  const listed = s.body.issues.slice(0, MAX_ISSUES);

  // 3. each issue's details, while time remains; issuesListed counts the
  // issues in the projects asked, each once: issues and notChecked add up to
  // it, both in the search's order whatever order the answers come in
  const asked = [];
  const seen = new Set();
  for (const item of listed) {
    const r = itemOf(item, org, projects);
    if (r.outside) continue;
    const shortId = r.issue != null ? r.issue.shortId : r.shortId;
    if (shortId != null) {
      if (seen.has(shortId)) continue;
      seen.add(shortId);
    }
    asked.push({shortId, issue: r.issue, what: r.notChecked});
  }
  coverage.issuesListed = asked.length;

  // one issue -> {issue} whole, or {what}: why it is not checked
  const detailed = async ({shortId, issue, what}) => {
    if (what != null) return {what};
    if (late()) { coverage.deadlineHit = true; return {what: 'not read before the cutoff'}; }
    let d;
    try {
      d = await read('get_issue_details', {organizationSlug: org, regionUrl: REGION_URL, issueId: shortId});
    } catch (e) {
      // the module's own table errors are its bugs, never one issue's
      if (ownTableError(e)) throw e;
      return {what: 'its details couldn\'t be read'};
    }
    if (d.refused != null) return {what: `Sentry refused its details (${remote.classOf(d.refused)})`};
    // the details must be the issue asked for, and say when it was first seen
    if (d.body.issue == null || typeof d.body.issue !== 'object' || d.body.issue.shortId !== shortId) return {what: 'an answer this module can\'t read'};
    const firstSeen = firstSeenOf(d.body);
    if (firstSeen == null) return {what: 'an answer this module can\'t read'};
    const level = levelOf(d.body);
    if (level == null) return {what: 'its level couldn\'t be read'};
    const frames = framesOf(d.body);
    if (frames == null) return {what: FIELD_UNREAD};
    return {issue: {...issue, firstSeen, level, frames, releaseCommit: releaseCommitOf(d.body)}};
  };
  const found = [];
  let next = 0;
  const reader = async () => {
    while (next < asked.length) {
      const k = next++;
      try {
        found[k] = await detailed(asked[k]);
      } catch (e) {
        // (a bug of the module's ends the read: no other call starts)
        next = asked.length;
        throw e;
      }
    }
  };
  await Promise.all(Array.from({length: DETAILS_AT_ONCE}, reader));

  const issues = [];
  found.forEach((f, k) => {
    if (f.issue != null) issues.push(f.issue); else coverage.notChecked.push({shortId: asked[k].shortId, what: f.what});
  });
  return answer(issues);
};
