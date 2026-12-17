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
// missingScope}} when the tool answered with isError (refusalOf, below). Throws
// TOOL_NOT_IN_TABLE or ARGUMENTS_NOT_IN_TABLE before any call;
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
  if (isObject(result) && result.isError === true) return {refused: refusalOf(result)};
  if (!isObject(result) || !isObject(result.structuredContent)) {
    throw ctx.error('REMOTE_ANSWER_INVALID', 'Sentry\'s server answered without the structured part this module reads');
  }
  return {body: result.structuredContent};
}

// A refusal -> {status, missingScope}: its HTTP status, or null when it can't be
// told, and whether the key lacks a scope, from the first text alone. Sentry's
// server writes prose, as its public source has it (getsentry/sentry-mcp,
// formatErrorForUser): a heading, then its own words. The status is read only
// where the server writes it, from the start of the text; Sentry's message
// further in, which can hold anyone's words, sets nothing. A 403 without the
// missing scope's heading has another cause (a plan that can't search several
// projects at once). JSON with a status is read too. Only these two leave the text.
const WRITTEN = [
  /^\*\*(?:Input )?Error\*\*\s+There was an HTTP ([1-5]\d\d) (?:server )?error with\b/,
  /^\*\*Input Error\*\*\s+It looks like there was a problem with the input you provided\.\s+API error \(([1-5]\d\d)\): /
];
function refusalOf(result) {
  const first = Array.isArray(result.content) ? result.content.find((c) => c != null && c.type === 'text' && typeof c.text === 'string') : null;
  const text = first != null ? first.text : '';
  if (/^\*\*Missing Permission\*\*\s*\n/.test(text)) return {status: 403, missingScope: true};
  // (a key Sentry doesn't accept is turned away here, at a tool's call: the server lets any key connect)
  if (/^\*\*Access Token Rejected\*\*\s*\n/.test(text)) return {status: 401, missingScope: false};
  if (/^\*\*Rate Limited\*\*\s*\n/.test(text)) return {status: 429, missingScope: false};
  for (const form of WRITTEN) {
    const m = form.exec(text);
    if (m != null) return {status: Number(m[1]), missingScope: false};
  }
  let j;
  try { j = JSON.parse(text); } catch { j = null; }
  return {status: isObject(j) && Number.isInteger(j.status) && j.status >= 100 && j.status <= 599 ? j.status : null, missingScope: false};
}

// A refusal's class: scope (the key lacks one, as Sentry's server says), rate
// (429), else unknown: a 403 that names no missing scope has another cause.
const classOf = ({status, missingScope}) => (missingScope ? 'scope' : status === 429 ? 'rate' : 'unknown');

module.exports = {REMOTE, TOOLS, ALSO_EMPTY, VALUES, request, refusalOf, classOf};
