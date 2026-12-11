'use strict';
// The key line of api.json: "The runtime sends the token to Sentry. In a worker, which is how ch-local always runs
// modules, this module's code is not given it." Shown on the package as packed, in the runtime this repository pins
// (stdio, --workerThread, --moduleSandbox enforce): the token is in the runtime's environment and allowed for the
// remote's origin, whose calls go to a local stand-in (--remoteOriginMap, an acceptance-run option). In the packed
// copy the remote's url is moved to an .invalid origin, so the test token can't leave this machine; its credential
// variable, header and scheme are read from package.json with the runtime's defaults. A probe action, added to the
// copy only, runs in the module's worker and hands back what that code can see: every environment value, what
// /proc/self/environ and a child process's environment give it (or that they are refused), the settings, ctx, and
// find_organizations' answer through ctx.call. The token is in none of them, nor in its base64, base64url or
// URL-encoded forms, while the stand-in received it after the declared scheme, so it was set, and sent by the runtime.
// The probe returns its findings as sha256s of each word (each run of [A-Za-z0-9_-]), so a long value cut at the
// output's egress can't hide the token; a setting's canary and the org the stand-in answers are found the same way,
// which shows each place is searched. A limit: a token joined to other word characters is not found.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {spawn, spawnSync} = require('node:child_process');

const REPO = path.join(__dirname, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
const REMOTE = PKG.countinghouse.remotes.find((r) => r.name === 'sentry');
// the declaration's credential with the runtime's defaults: a string is the variable; header Authorization, scheme Bearer
const CREDENTIAL = {header: 'Authorization', scheme: 'Bearer', ...(typeof REMOTE.credential === 'string' ? {env: REMOTE.credential} : REMOTE.credential)};
// the packed copy's remote, moved off the real host
const URL_IN_COPY = `https://sentry-key-probe.invalid${new URL(REMOTE.url).pathname}`;
const ORIGIN = new URL(URL_IN_COPY).origin;
const RUNTIME = path.dirname(require.resolve('countinghouse/package.json'));
const ENTRY = path.join(RUNTIME, 'bin', 'countinghouse-stdio.js');
const SDK = path.dirname(path.dirname(require.resolve('@modelcontextprotocol/sdk/client/index.js', {paths: [RUNTIME]})));
const {Server} = require(path.join(SDK, 'server', 'index.js'));
const {StreamableHTTPServerTransport} = require(path.join(SDK, 'server', 'streamableHttp.js'));
const {ListToolsRequestSchema, CallToolRequestSchema} = require(path.join(SDK, 'types.js'));

// Synthetic, built at run time.
const TOKEN = ['fake', 'sentry', 'token', 'Q'.repeat(40)].join('-');
const CANARY = 'ZQXKEYPROBE';
const ORG = 'acme-example';
const hash = (s) => crypto.createHash('sha256').update(s).digest('hex');
const SENT = CREDENTIAL.scheme === '' ? TOKEN : `${CREDENTIAL.scheme} ${TOKEN}`;
// the token's words, as sent and encoded: every long word of each form
const NEEDLES = [TOKEN, SENT].flatMap((v) => [v, Buffer.from(v).toString('base64'), Buffer.from(v).toString('base64url'), encodeURIComponent(v)])
  .flatMap((f) => f.split(/[^A-Za-z0-9_-]+/)).filter((w) => w.length >= 20).map(hash);

// Sentry's MCP server, as far as find_organizations: stateless, one transport per request; every request's headers kept.
function standIn() {
  const headers = [];
  const errors = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', async () => {
      headers.push(req.headers);
      let message;
      try { message = body !== '' ? JSON.parse(body) : undefined; } catch { res.writeHead(400); return res.end(); }
      try {
        const mcp = new Server({name: 'sentry-stand-in', version: '0'}, {capabilities: {tools: {}}});
        mcp.setRequestHandler(ListToolsRequestSchema, async () => ({tools: REMOTE.tools.map((name) => ({name, inputSchema: {type: 'object'}}))}));
        mcp.setRequestHandler(CallToolRequestSchema, async () => ({content: [{type: 'text', text: JSON.stringify([{slug: ORG, name: 'Acme Example'}])}]}));
        const transport = new StreamableHTTPServerTransport({sessionIdGenerator: undefined, enableJsonResponse: true});
        res.on('close', () => { transport.close(); mcp.close(); });
        await mcp.connect(transport);
        await transport.handleRequest(req, res, message);
      } catch (e) {
        errors.push(String(e && e.stack));
        if (!res.headersSent) res.writeHead(500);
        res.end();
      }
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({server, headers, errors, port: server.address().port})));
}

const PROBE = `'use strict';
const crypto = require('node:crypto');
const words = (s, into) => { for (const w of String(s).split(/[^A-Za-z0-9_-]+/)) if (w !== '') into.add(crypto.createHash('sha256').update(w).digest('hex')); };
const text = (v) => { const seen = new WeakSet(); try { return JSON.stringify(v, (k, x) => { if (typeof x === 'function') return 'fn:' + String(x); if (x != null && typeof x === 'object') { if (seen.has(x)) return null; seen.add(x); } return x; }); } catch (e) { return 'unreadable'; } };
module.exports = async (input, ctx) => {
  const env = new Set(); const settings = new Set(); const ctxWords = new Set(); const answer = new Set();
  for (const [k, v] of Object.entries(process.env)) { words(k, env); words(v, env); }
  const ways = {};
  try { words(require('node:fs').readFileSync('/proc/self/environ', 'utf8'), env); ways.procEnviron = 'read'; } catch (e) { ways.procEnviron = String(e && e.code); }
  try { words(require('node:child_process').execFileSync(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(process.env))'], {encoding: 'utf8'}), env); ways.child = 'ran'; } catch (e) { ways.child = String(e && e.code); }
  words(text(ctx.settings), settings);
  for (const k of Object.getOwnPropertyNames(ctx)) { words(k, ctxWords); words(text(ctx[k]), ctxWords); }
  let called = false;
  try { words(text(await ctx.call('remote:sentry/find_organizations', {})), answer); called = true; } catch (e) { words(String(e && e.message), answer); }
  return {output: {called, ways, envCount: Object.keys(process.env).length, env: [...env], settings: [...settings], ctx: [...ctxWords], answer: [...answer]}};
};
`;

function build(home) {
  const packs = path.join(home, 'packs');
  fs.mkdirSync(packs);
  // the files npm packs, copied as they are (npm through node, so it runs on Windows too; no tar)
  const cli = /npm-cli\.c?js$/.test(process.env.npm_execpath || '') ? process.env.npm_execpath : null;
  const npm = cli ? [process.execPath, [cli]] : ['npm', []];
  const packed = spawnSync(npm[0], [...npm[1], 'pack', '--dry-run', '--json', '--ignore-scripts'], {cwd: REPO, encoding: 'utf8', shell: !cli && process.platform === 'win32'});
  assert.strictEqual(packed.status, 0, packed.error ? String(packed.error) : packed.stderr);
  const part = path.join(packs, 'ch-access-sentry');
  for (const {path: f} of JSON.parse(packed.stdout)[0].files) {
    fs.mkdirSync(path.dirname(path.join(part, f)), {recursive: true});
    fs.copyFileSync(path.join(REPO, f), path.join(part, f));
  }
  // the remote, moved to an .invalid origin in the copy
  const pkg = JSON.parse(fs.readFileSync(path.join(part, 'package.json'), 'utf8'));
  pkg.countinghouse.remotes.find((r) => r.name === 'sentry').url = URL_IN_COPY;
  fs.writeFileSync(path.join(part, 'package.json'), JSON.stringify(pkg));
  // the probe action, in the copy only
  const api = JSON.parse(fs.readFileSync(path.join(part, 'api.json'), 'utf8'));
  api.device.serviceList['urn:ch-packs:serviceID:sentryService'].actionList.push({name: 'probe', description: 'A test probe.',
    input: {schema: '/sentryService/probe/input'}, output: {schema: '/sentryService/probe/output'}});
  fs.writeFileSync(path.join(part, 'api.json'), JSON.stringify(api));
  const schema = JSON.parse(fs.readFileSync(path.join(part, 'schema.json'), 'utf8'));
  schema.sentryService.probe = {input: {type: 'object', additionalProperties: false}, output: {type: 'object'}};
  fs.writeFileSync(path.join(part, 'schema.json'), JSON.stringify(schema));
  fs.writeFileSync(path.join(part, 'handlers', 'sentryService', 'probe.js'), PROBE);
  // a scenario that calls it (a part's own tools are never listed to a client)
  const sc = path.join(packs, 'key-probe-scenario');
  fs.mkdirSync(path.join(sc, 'handlers', 'probeService'), {recursive: true});
  fs.writeFileSync(path.join(sc, 'package.json'), JSON.stringify({name: 'key-probe-scenario', version: '0.0.0', license: 'Apache-2.0',
    countinghouse: {role: 'scenario', calls: ['ch-access-sentry/sentryService.probe']}}));
  fs.writeFileSync(path.join(sc, 'api.json'), JSON.stringify({device: {friendlyName: 'key-probe-scenario', manufacturer: 'probe', modelDescription: 'A test probe.',
    serviceList: {'urn:probe:serviceID:probeService': {actionList: [{name: 'probe', description: 'Calls the part\'s probe.',
      input: {schema: '/probeService/probe/input'}, output: {schema: '/probeService/probe/output'}}]}}}}));
  fs.writeFileSync(path.join(sc, 'schema.json'), JSON.stringify({$schema: 'https://json-schema.org/draft/2020-12/schema', $id: '#/', type: 'object',
    probeService: {probe: {input: {type: 'object', additionalProperties: false}, output: {type: 'object'}}}}));
  fs.writeFileSync(path.join(sc, 'handlers', 'probeService', 'probe.js'),
    `'use strict';\nmodule.exports = async (input, ctx) => ({output: (await ctx.call('ch-access-sentry/sentryService.probe', {})).output});\n`);
  return {packs, part, sc};
}

test('the module\'s code in its worker is not given the token; the runtime sends it to Sentry', {timeout: 120000}, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-access-sentry-key-'));
  let sentry = null;
  let child = null;
  let done = null;
  try {
    sentry = await standIn();
    const {packs, part, sc} = build(home);
    const allowance = path.join(home, 'remote-credentials.json');
    fs.writeFileSync(allowance, JSON.stringify({[ORIGIN]: [CREDENTIAL.env]}));
    const settings = path.join(home, 'module-settings.json');
    fs.writeFileSync(settings, JSON.stringify({[PKG.name]: {sentryOrg: CANARY}}));
    child = spawn(process.execPath, [ENTRY, '--workerThread', '--moduleSandbox', 'enforce', '--store', 'local',
      '--storePath', path.join(home, 'store'), '--modulePath', path.join(home, 'modules'), '--moduleDataPath', path.join(home, 'module_data'),
      '--modulesRoot', packs, '--loadModule', sc, '--partDir', part, '--requestTimeout', '30',
      '--remoteCredentials', allowance, '--moduleSettings', settings, '--remoteOriginMap', `${ORIGIN}=http://127.0.0.1:${sentry.port}`],
    {env: {...process.env, [CREDENTIAL.env]: TOKEN, COUNTINGHOUSE_ACCEPTANCE: '1'}, stdio: ['pipe', 'pipe', 'pipe']});
    done = new Promise((resolve) => { child.once('close', resolve); child.once('error', resolve); });
    let err = '';
    let partial = '';
    const waiting = new Map();
    let gone = null; // why the runtime can't answer any more, once it can't: every request waiting or made after fails with it
    const failAll = (e) => {
      gone = gone || e;
      for (const settle of waiting.values()) settle(null, gone);
      waiting.clear();
    };
    child.on('error', (e) => failAll(new Error(`the runtime could not run: ${e.message}`)));
    child.stdin.on('error', (e) => failAll(new Error(`writing to the runtime failed (${e.code}): ${err.slice(-2000)}`)));
    // 'close' comes after stdout and stderr have ended, so an answer or a stack the runtime wrote is read first
    child.once('close', (code, signal) => failAll(new Error(`the runtime exited (${code}, ${signal}): ${err.slice(-2000)}`)));
    child.stderr.on('data', (d) => { err += d; });
    child.stdout.on('data', (d) => {
      const lines = (partial + d).split('\n');
      partial = lines.pop();
      for (const l of lines) {
        let m = null;
        try { m = JSON.parse(l); } catch { continue; }
        if (m != null && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); }
      }
    });
    let id = 1;
    const request = (method, params) => new Promise((resolve, reject) => {
      if (gone != null) { reject(gone); return; }
      const n = id++;
      const timer = setTimeout(() => { waiting.delete(n); reject(new Error(`no answer to ${method}: ${err.slice(-2000)}`)); }, 60000);
      waiting.set(n, (m, e) => { clearTimeout(timer); if (e) reject(e); else resolve(m); });
      child.stdin.write(JSON.stringify({jsonrpc: '2.0', id: n, method, params}) + '\n');
    });
    await request('initialize', {protocolVersion: '2025-11-25', capabilities: {}, clientInfo: {name: 'key-probe', version: '0'}});
    child.stdin.write(JSON.stringify({jsonrpc: '2.0', method: 'notifications/initialized'}) + '\n');
    const listed = await request('tools/list', {});
    assert.ok(listed.result != null, `${JSON.stringify(listed).slice(0, 800)} ${err.slice(-2000)}`);
    const tools = listed.result.tools.map((t) => t.name);
    const name = tools.find((t) => /probe/.test(t));
    assert.ok(name != null, `no probe tool: ${JSON.stringify(tools)} ${err.slice(-2000)}`);
    const r = await request('tools/call', {name, arguments: {}});
    const out = r.result != null ? r.result.structuredContent : null;
    assert.ok(out != null && Array.isArray(out.env), `${JSON.stringify(r).slice(0, 800)} ${err.slice(-2000)}`);
    assert.match(err, /module sandbox: mode enforce/);
    t.diagnostic(`other ways to the environment: ${JSON.stringify(out.ways)}`);
    // the runtime had the token and sent it to the remote's origin, for the probe's call
    assert.strictEqual(out.called, true, `find_organizations answered ${sentry.errors.join(' ')}`);
    assert.ok(sentry.headers.some((h) => h[CREDENTIAL.header.toLowerCase()] === SENT), 'the stand-in got the token');
    // each place is searched: the setting's canary is in the settings and in ctx; the answer is read
    assert.ok(out.settings.includes(hash(CANARY)), 'settings searched');
    assert.ok(out.ctx.includes(hash(CANARY)), 'ctx searched');
    assert.ok(out.answer.includes(hash(ORG)), 'answer searched');
    // and the token is in none of them
    for (const where of ['env', 'settings', 'ctx', 'answer']) assert.ok(!NEEDLES.some((n) => out[where].includes(n)), `the token is in ${where} ${JSON.stringify(out.ways)}`);
  } finally {
    if (done != null) {
      if (child.exitCode == null && child.signalCode == null) {
        child.stdin.end();
        child.kill();
      }
      // a runtime that doesn't stop on SIGTERM is killed, so the folder below is still removed
      const timer = setTimeout(() => child.kill('SIGKILL'), 10000);
      await done;
      clearTimeout(timer);
    }
    if (sentry != null) {
      sentry.server.closeAllConnections();
      await new Promise((resolve) => sentry.server.close(resolve));
    }
    fs.rmSync(home, {recursive: true, force: true});
  }
});
