'use strict';
// ch-access-sentry/sentryService.recentIssues: {projects, days, notAfter?} ->
// {org, window, issues, coverage}, the shape ch-step-issue-report's assemble
// takes: the org's unresolved issues last seen in the window, in the projects
// asked, at most 10, each with the listed fields, its level and its in-app frames.
//
// Calls, at most 12: find_organizations (the org check, first, and nothing
// else is read when it fails), one search_issues, then get_issue_details for
// each issue listed, in order, while the clock is at or before notAfter.
const remote = require('../../lib/remote');
const clock = require('../../lib/clock');
const {REGION_URL, SLUG, MAX_ISSUES, FIELD_UNREAD, orgSupported, periodOf, queryOf, levelOf, releaseCommitOf, framesOf, itemOf} = require('../../lib/issues');

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_PROJECTS = 3;
const MAX_DAYS = 30;

// The refusal, verbatim.
const ORG_REFUSAL = 'Nothing was read from your issues, and nothing was written. Pack 2 reads sentry.io organizations in the US region, and the organization in your settings isn\'t one of them, or its region couldn\'t be told. An EU-region or self-hosted Sentry is not supported in 1.1.';

const invalid = (ctx, message) => ctx.error('INPUT_REJECTED', message);
const refused = (ctx, status) => ctx.error('SENTRY_REFUSED', 'Sentry refused the read', {class: remote.classOf(status)});

// lib/remote.js's own refusals, thrown before any call: no remote text in them
const ownTableError = (e) => e != null && (e.code === 'TOOL_NOT_IN_TABLE' || e.code === 'ARGUMENTS_NOT_IN_TABLE');

module.exports = async (input, ctx) => {
  const org = ctx.settings != null ? ctx.settings.sentryOrg : undefined;
  if (typeof org !== 'string' || !SLUG.test(org)) throw ctx.error('SETTING_REJECTED', 'sentryOrg must be the slug of a sentry.io organization');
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
  const answer = (issues) => { coverage.calls = calls; return {output: {org, window, issues, coverage}}; };
  if (late()) { coverage.deadlineHit = true; return answer([]); }

  // 1. the org check, before anything else: any answer but the org's own US
  // entry is the one refusal, and so is any failure of the read (its own
  // text never shows), except the module's own table errors, its bugs
  let o;
  try {
    o = await read('find_organizations', {query: org});
  } catch (e) {
    if (ownTableError(e)) throw e;
    throw ctx.error('ORG_NOT_SUPPORTED', ORG_REFUSAL);
  }
  if (o.refused != null || !orgSupported(o.body, org)) throw ctx.error('ORG_NOT_SUPPORTED', ORG_REFUSAL);
  if (late()) { coverage.deadlineHit = true; return answer([]); }

  // 2. one search: fixed parts only
  const s = await read('search_issues', {organizationSlug: org, regionUrl: REGION_URL, query: queryOf(projects, days), limit: MAX_ISSUES, sort: 'freq', period: periodOf(days)});
  if (s.refused != null) throw refused(ctx, s.refused.status);
  if (!Array.isArray(s.body.issues)) throw ctx.error('REMOTE_ANSWER_INVALID', 'Sentry\'s search answered without a list of issues');
  const listed = s.body.issues.slice(0, MAX_ISSUES);

  // 3. each issue's details, in order, while time remains; issuesListed counts
  // the issues in the projects asked, each once: issues and notChecked add up to it
  const issues = [];
  const seen = new Set();
  for (const item of listed) {
    const r = itemOf(item, org, projects);
    if (r.outside) continue;
    const shortId = r.issue != null ? r.issue.shortId : r.shortId;
    if (shortId != null) {
      if (seen.has(shortId)) continue;
      seen.add(shortId);
    }
    coverage.issuesListed++;
    if (r.notChecked != null) { coverage.notChecked.push({shortId, what: r.notChecked}); continue; }
    if (late()) { coverage.deadlineHit = true; coverage.notChecked.push({shortId, what: 'not read before the cutoff'}); continue; }
    let d;
    try {
      d = await read('get_issue_details', {organizationSlug: org, regionUrl: REGION_URL, issueId: shortId});
    } catch (e) {
      // the module's own table errors are its bugs, never one issue's
      if (ownTableError(e)) throw e;
      coverage.notChecked.push({shortId, what: 'its details couldn\'t be read'});
      continue;
    }
    if (d.refused != null) { coverage.notChecked.push({shortId, what: `Sentry refused its details (${remote.classOf(d.refused.status)})`}); continue; }
    // the details must be the issue asked for
    if (d.body.issue == null || typeof d.body.issue !== 'object' || d.body.issue.shortId !== shortId) {
      coverage.notChecked.push({shortId, what: 'an answer this module can\'t read'});
      continue;
    }
    const level = levelOf(d.body);
    if (level == null) { coverage.notChecked.push({shortId, what: 'its level couldn\'t be read'}); continue; }
    const frames = framesOf(d.body);
    if (frames == null) { coverage.notChecked.push({shortId, what: FIELD_UNREAD}); continue; }
    issues.push({...r.issue, level, frames, releaseCommit: releaseCommitOf(d.body)});
  }
  return answer(issues);
};
