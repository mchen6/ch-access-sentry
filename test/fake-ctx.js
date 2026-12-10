'use strict';
// A fake ctx for handler tests: ctx.call('remote:sentry/<tool>', args) answers from
// the routes a test gives, and records every call (its tool, its argument keys and
// its arguments, as sent). No network, nothing written to disk.
const {CountinghouseError} = require('countinghouse/lib/countinghouse-error');

// routes: {<tool>: answer | (args, n) => answer}; an answer is an MCP
// CallToolResult, or an Error to throw (a transport failure).
// opts.settings: the module's settings; opts.clock: () => ms, for the cutoff.
function fakeCtx(routes, opts = {}) {
  const calls = [];
  const clock = opts.clock || (() => 0);
  return {
    calls,
    settings: Object.freeze({__proto__: null, ...(opts.settings || {})}),
    now: clock,
    // the runtime's own ctx.error (lib/handler-ctx.js)
    error: (code, message, details) => CountinghouseError.module(code, message, details),
    call: async (address, args) => {
      const m = /^remote:sentry\/(.+)$/.exec(address);
      const tool = m != null ? m[1] : null;
      calls.push({n: calls.length, address, tool, keys: Object.keys(args || {}).sort(), args, at: clock()});
      const route = tool != null ? routes[tool] : undefined;
      if (route === undefined) throw new Error(`fake ctx: no route for ${address}`);
      const answer = typeof route === 'function' ? route(args, calls.length - 1) : route;
      if (answer instanceof Error) throw answer;
      return answer;
    }
  };
}

// An MCP result carrying structuredContent and the same JSON as its text, as
// Sentry's server answers.
const result = (structured) => ({content: [{type: 'text', text: JSON.stringify(structured)}], structuredContent: structured});
const refused = (text) => ({isError: true, content: [{type: 'text', text}]});

module.exports = {fakeCtx, result, refused};
