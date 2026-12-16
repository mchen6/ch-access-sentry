'use strict';
// The one place this module names Sentry's MCP tools, and the exact argument
// keys each call sends. Only read tools are here: a tool that isn't (Sentry's
// server also offers tools that change issues, projects and keys) is refused
// before any call, whatever the token would allow. The runtime refuses it too:
// the manifest declares these tools only.
//
// ctx.call on a remote, `remote:<name>/<tool>`, resolves to the MCP
// CallToolResult as the server sent it (countinghouse's remote client), here
// with structuredContent: the only part this module reads.
const REMOTE = 'sentry';

const TOOLS = Object.freeze({
  find_organizations: Object.freeze(['query']),
  search_issues: Object.freeze(['organizationSlug', 'regionUrl', 'query', 'limit', 'sort', 'period']),
  get_issue_details: Object.freeze(['organizationSlug', 'regionUrl', 'issueId'])
});

// The tools also sent with no argument at all: find_organizations lists every
// organization the token sees (for an unset sentryOrg). No page's cursor is
// ever sent: a list with more pages is read as incomplete.
const ALSO_EMPTY = Object.freeze(['find_organizations']);

// The keys whose value is one of a fixed few: a search's period only as one of
// the four the module maps a window to (Sentry refuses any outside its own six).
const VALUES = Object.freeze({
  search_issues: Object.freeze({period: Object.freeze(['24h', '7d', '14d', '30d'])})
});

const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const isObject = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
// a plain object: its prototype Object.prototype or null (no class instance, Map or inherited keys)
const isPlain = (v) => isObject(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v));

// A tool's call -> {body} (its structuredContent), or {refused: {status,
// badRequest}} when the tool answered with isError (status: the JSON status its
// text gives, or null; badRequest: whether it is a 400, below). Throws TOOL_NOT_IN_TABLE or ARGUMENTS_NOT_IN_TABLE before any call;
// REMOTE_ANSWER_INVALID for an answer without structured content.
async function request(ctx, tool, args) {
  if (typeof tool !== 'string' || !own(TOOLS, tool)) {
    throw ctx.error('TOOL_NOT_IN_TABLE', 'this module calls only the Sentry tools it lists');
  }
  const keys = TOOLS[tool];
  const sent = isPlain(args) ? Object.keys(args) : null;
  const fixed = own(VALUES, tool) ? VALUES[tool] : {};
  const empty = sent != null && sent.length === 0 && ALSO_EMPTY.includes(tool);
  if (!empty && (sent == null || sent.length !== keys.length || !keys.every((k) => own(args, k))
    || !Object.keys(fixed).every((k) => fixed[k].includes(args[k])))) {
    throw ctx.error('ARGUMENTS_NOT_IN_TABLE', 'this module sends each Sentry tool only the arguments it lists');
  }
  const result = await ctx.call(`remote:${REMOTE}/${tool}`, args);
  if (isObject(result) && result.isError === true) return {refused: {status: statusOf(result), badRequest: isBadRequest(result)}};
  if (!isObject(result) || !isObject(result.structuredContent)) {
    throw ctx.error('REMOTE_ANSWER_INVALID', 'Sentry\'s server answered without the structured part this module reads');
  }
  return {body: result.structuredContent};
}

// A refusal's status: the `status` of the JSON its first text gives, a whole
// number from 100 to 599, else null (a 403 is `scope` only
// with isError; any other shape is `unknown`).
function statusOf(result) {
  const first = Array.isArray(result.content) ? result.content.find((c) => c != null && c.type === 'text' && typeof c.text === 'string') : null;
  if (first == null) return null;
  let j;
  try { j = JSON.parse(first.text); } catch { return null; }
  return isObject(j) && Number.isInteger(j.status) && j.status >= 100 && j.status <= 599 ? j.status : null;
}

// Whether a refusal is a 400, or says a project of the search isn't found: by
// its JSON status, or, with none, by what Sentry's server writes (prose, as its
// public source has it): "There was an HTTP 400 error with your request", the
// first status it names; or, where it suggests a fix and names no status, the
// sentence about projects. Any other number is none: a limit, a duration, a
// project's name. Only this yes or no leaves the text.
const HTTP_STATUS = /\bHTTP ([1-5]\d\d)\b/;
const NOT_FOUND = /\bdo not exist or are not actively selected\b/;
function isBadRequest(result) {
  const status = statusOf(result);
  if (status != null) return status === 400;
  const text = (Array.isArray(result.content) ? result.content : []).filter((c) => c != null && c.type === 'text' && typeof c.text === 'string').map((c) => c.text).join('\n');
  const said = HTTP_STATUS.exec(text);
  return said != null ? said[1] === '400' : NOT_FOUND.test(text);
}

// A refusal's class: scope (403), rate (429), else unknown.
const classOf = (status) => (status === 403 ? 'scope' : status === 429 ? 'rate' : 'unknown');

module.exports = {REMOTE, TOOLS, ALSO_EMPTY, VALUES, request, statusOf, classOf};
