'use strict';
// The organization every read of this module starts with, and the refusals
// they share: the sentryOrg setting's org, or the only one the key sees, and
// the US-region check (find_organizations, the first call; nothing else is
// read when it fails). Moved here from recentIssues' handler as it was.
const remote = require('./remote');
const {SLUG, orgSupported, orgList} = require('./issues');

// The refusal, verbatim.
const ORG_REFUSAL = 'Nothing was read from your issues, and nothing was written. Only sentry.io organizations in the US region can be read, and the organization in your settings, or the only one your Sentry key can see, isn\'t one of them, or its region couldn\'t be told. An EU-region or self-hosted Sentry is not supported.';

// The refusals of an unset sentryOrg, verbatim. Several: the names shown (backquoted, `a`, `b` and `c`), then how
// many more of a whole list, or "and others" of a list with more pages (never a count); the example is the first name.
const ORGS_SHOWN = 5;
const NOTHING_READ = 'Nothing was read from your issues, and nothing was written.';
const NO_ORG = `${NOTHING_READ} Your Sentry key can't see any sentry.io organization. Check the key, or name the organization in ch-access-sentry's sentryOrg setting (\`ch-local settings set ch-access-sentry.sentryOrg\` followed by its slug).`;
const NO_NAME = `${NOTHING_READ} Your Sentry key's organizations couldn't be narrowed to one, so none was picked. Name the one to read in ch-access-sentry's sentryOrg setting (\`ch-local settings set ch-access-sentry.sentryOrg\` followed by its slug).`;
function severalOrgs(names, more, complete) {
  const shown = names.map((n) => `\`${n}\``);
  const tail = !complete ? 'others' : more > 0 ? `${more} more` : null;
  const list = tail != null ? `${shown.join(', ')} and ${tail}` : `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}`;
  return `${NOTHING_READ} Your Sentry key can see more than one organization (${list}), so none was picked. Name the one to read in ch-access-sentry's sentryOrg setting, for example \`ch-local settings set ch-access-sentry.sentryOrg ${names[0]}\`.`;
}

// sentryOrg unset: the one org of find_organizations' whole list, or the refusal
function pickOrg(ctx, body) {
  const list = orgList(body);
  if (list == null) throw ctx.error('ORG_NOT_SUPPORTED', ORG_REFUSAL);
  if (list.complete && list.orgs.length === 0) throw ctx.error('ORG_NOT_SEEN', NO_ORG);
  if (list.complete && list.orgs.length === 1) {
    const slug = list.orgs[0].slug;
    // (a name not slug-shaped, or none, is never picked and never shown: the no-name refusal, as among several)
    if (typeof slug !== 'string' || !SLUG.test(slug)) throw ctx.error('ORG_NOT_CHOSEN', NO_NAME);
    return slug;
  }
  // (Sentry's text is shown only when slug-shaped, so already plain; any other entry is counted, never shown)
  const names = [];
  for (let i = 0; i < list.orgs.length && names.length < ORGS_SHOWN; i++) {
    const slug = list.orgs[i].slug;
    if (typeof slug === 'string' && SLUG.test(slug) && !names.includes(slug)) names.push(slug);
  }
  throw ctx.error('ORG_NOT_CHOSEN', names.length === 0 ? NO_NAME : severalOrgs(names, list.orgs.length - names.length, list.complete));
}

// Sentry's refusal of the org check or the search, when nothing has been read:
// a key it doesn't accept, one without a scope, or the rate limit, as Sentry's
// server names them; any other, or one that can't be told, only as a refusal
const KEY_REJECTED = `${NOTHING_READ} Sentry didn't accept your key: it may be expired, revoked or mistyped. Put a valid one in ch-access-sentry's setting.`;
const KEY_LACKS = `${NOTHING_READ} Sentry says your key lacks a permission this needs. Use a Sentry personal token with \`org:read\`, \`project:read\` and \`event:read\`.`;
const RATE_LIMITED = `${NOTHING_READ} Sentry's rate limit was reached. Try again later.`;
const WORDS = {401: KEY_REJECTED, 429: RATE_LIMITED};
const refused = (ctx, refusal) => ctx.error('SENTRY_REFUSED', refusal.missingScope ? KEY_LACKS : WORDS[refusal.status] || 'Sentry refused the read', {class: remote.classOf(refusal)});

// lib/remote.js's own refusals, thrown before any call: no remote text in them
const ownTableError = (e) => e != null && (e.code === 'TOOL_NOT_IN_TABLE' || e.code === 'ARGUMENTS_NOT_IN_TABLE');
// a remote call the runtime failed or refused (an error it issued: origin
// 'runtime', as every CountinghouseError of its own; ctx.error's are 'module'):
// its timeout is the part's own refusal; any other is passed on as it came
const TIMEOUT = 'Sentry didn\'t answer in time: try again later.';
const runtimeFailure = (e) => e != null && typeof e === 'object' && e.origin === 'runtime';
// (this module's own, lib/remote.js: an answer without its structured part)
const unreadAnswer = (e) => e != null && !runtimeFailure(e) && e.code === 'REMOTE_ANSWER_INVALID';
const remoteFailure = (ctx, e) => (e.code === 'REMOTE_TIMEOUT' ? ctx.error('SENTRY_TIMEOUT', TIMEOUT) : e);

// 1. the org check, before anything else: an answer without the org's own
// US entry (an answer without its structured part too) is the region
// refusal; Sentry refusing the read is refused as the search's is; the
// runtime failing the call is said as such (above); the module's own table
// errors, its bugs, pass on. read: the handler's counted remote.request.
// -> the org's slug
async function checkOrg(ctx, read, pick, org) {
  let o;
  try {
    o = await read('find_organizations', pick ? {} : {query: org});
  } catch (e) {
    if (ownTableError(e)) throw e;
    if (unreadAnswer(e)) throw ctx.error('ORG_NOT_SUPPORTED', ORG_REFUSAL);
    if (runtimeFailure(e)) throw remoteFailure(ctx, e);
    // a defence: in a runtime a remote call rejects only with errors the
    // runtime issued. Anything else is refused unclassed, its text never shown
    throw refused(ctx, {status: null, missingScope: false});
  }
  if (o.refused != null) throw refused(ctx, o.refused);
  const slug = pick ? pickOrg(ctx, o.body) : org;
  if (!orgSupported(o.body, slug)) throw ctx.error('ORG_NOT_SUPPORTED', ORG_REFUSAL);
  return slug;
}

// The sentryOrg setting: undefined (unset: pick the only org), else a slug
function settingOf(ctx) {
  const setting = ctx.settings != null ? ctx.settings.sentryOrg : undefined;
  if (setting !== undefined && (typeof setting !== 'string' || !SLUG.test(setting))) throw ctx.error('SETTING_REJECTED', 'sentryOrg must be the slug of a sentry.io organization');
  return setting;
}

module.exports = {NOTHING_READ, checkOrg, settingOf, refused, ownTableError, runtimeFailure, remoteFailure};
