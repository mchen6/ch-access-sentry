'use strict';
// ch-access-sentry/sentryService.issuesById: {shortIds, notAfter?} ->
// {org, issues, coverage}: each issue the short ids name in the organization,
// in any project and any status, in recentIssues' issue shape plus its status
// (lib/issues.js detailsIssueOf). Read only.
//
// The org is found and checked as recentIssues does it (lib/org.js), with the
// same refusals; nothing else is read when that fails.
//
// Calls, at most 11: find_organizations, then get_issue_details for each id,
// DETAILS_AT_ONCE at a time, each started in the order asked while the clock is
// at or before notAfter. No search is made.
const remote = require('../../lib/remote');
const clock = require('../../lib/clock');
const {REGION_URL, SHORT_ID, detailsIssueOf} = require('../../lib/issues');
const {checkOrg, settingOf, ownTableError} = require('../../lib/org');

const MAX_IDS = 10;
const DETAILS_AT_ONCE = 3;
const CUTOFF = 'not read before the cutoff';

const invalid = (ctx, message) => ctx.error('INPUT_REJECTED', message);

module.exports = async (input, ctx) => {
  const setting = settingOf(ctx);
  const pick = setting === undefined;
  const shortIds = input != null ? input.shortIds : undefined;
  if (!Array.isArray(shortIds) || shortIds.length < 1 || shortIds.length > MAX_IDS || !shortIds.every((s) => typeof s === 'string' && SHORT_ID.test(s))
    || new Set(shortIds).size !== shortIds.length) {
    throw invalid(ctx, `shortIds must be 1 to ${MAX_IDS} different Sentry short ids, as Sentry shows them (PROJECT-1A2)`);
  }
  const notAfter = input.notAfter;
  if (notAfter !== undefined && !(Number.isSafeInteger(notAfter) && notAfter >= 0)) throw invalid(ctx, 'notAfter must be a time in ms');
  const late = () => notAfter !== undefined && clock.now() > notAfter;

  let calls = 0;
  const read = (tool, args) => { calls++; return remote.request(ctx, tool, args); };
  const coverage = {asked: shortIds.length, calls: 0, deadlineHit: false, notChecked: []};
  let org = setting;
  const answer = (found) => {
    const issues = [];
    shortIds.forEach((shortId, k) => {
      const f = found[k] || {what: CUTOFF};
      if (f.issue != null) issues.push(f.issue); else coverage.notChecked.push({shortId, what: f.what});
    });
    coverage.calls = calls;
    return {output: {org, issues, coverage}};
  };
  // (unset, the org check is the one call made even when late: the answer names its org, and the cutoff is said after it)
  if (late() && !pick) { coverage.deadlineHit = true; return answer([]); }

  // 1. the org check, before anything else (lib/org.js)
  org = await checkOrg(ctx, read, pick, org);
  if (late()) { coverage.deadlineHit = true; return answer([]); }

  // 2. each issue's details, while time remains
  const detailed = async (shortId) => {
    if (late()) { coverage.deadlineHit = true; return {what: CUTOFF}; }
    let d;
    try {
      d = await read('get_issue_details', {organizationSlug: org, regionUrl: REGION_URL, issueId: shortId});
    } catch (e) {
      // the module's own table errors are its bugs, never one issue's
      if (ownTableError(e)) throw e;
      return {what: 'its details couldn\'t be read'};
    }
    // (a 404, as Sentry's server writes it: no issue for this id that the key can see in the org, or its latest event
    // gone; the server's calls behind the tool can't be told apart, so the words claim no more than that)
    if (d.refused != null) return {what: d.refused.status === 404 ? 'Sentry found no such issue for this key' : `Sentry refused its details (${remote.classOf(d.refused)})`};
    const r = detailsIssueOf(d.body, org, shortId);
    return r.issue != null ? {issue: r.issue} : {what: r.notChecked};
  };
  const found = [];
  let next = 0;
  const reader = async () => {
    while (next < shortIds.length) {
      const k = next++;
      try {
        found[k] = await detailed(shortIds[k]);
      } catch (e) {
        // (a bug of the module's ends the read: no other call starts)
        next = shortIds.length;
        throw e;
      }
    }
  };
  await Promise.all(Array.from({length: DETAILS_AT_ONCE}, reader));
  return answer(found);
};
