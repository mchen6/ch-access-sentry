'use strict';
// sentryOrg is not required: unset, the module uses the only organization its token sees (find_organizations with no
// argument). Shown on the package as packed, in the runtime this repository pins (stdio, --workerThread,
// --moduleSandbox enforce), started both ways a module's settings reach it, with sentryOrg left unset and a token the
// runtime would send: under --settingsFile (as ch-local starts it) and under --moduleSettings (an operator's file) the
// module loads, and a call through a scenario reaches Sentry's find_organizations once, with no argument, and nothing
// else when it sees two organizations; the scenario's caller gets that refusal's code with both names, across the hop.
// With sentryOrg set in the same file, the call asks for that organization. The remote's url is moved to an .invalid
// origin in the copy, whose calls go to the local stand-in (--remoteOriginMap, an acceptance-run option).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {spawn, spawnSync} = require('node:child_process');

const REPO = path.join(__dirname, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
const REMOTE = PKG.countinghouse.remotes.find((r) => r.name === 'sentry');
const CREDENTIAL = {header: 'Authorization', scheme: 'Bearer', ...(typeof REMOTE.credential === 'string' ? {env: REMOTE.credential} : REMOTE.credential)};
const URL_IN_COPY = `https://sentry-required-probe.invalid${new URL(REMOTE.url).pathname}`;
const ORIGIN = new URL(URL_IN_COPY).origin;
const RUNTIME = path.dirname(require.resolve('countinghouse/package.json'));
const ENTRY = path.join(RUNTIME, 'bin', 'countinghouse-stdio.js');
const SDK = path.dirname(path.dirname(require.resolve('@modelcontextprotocol/sdk/client/index.js', {paths: [RUNTIME]})));
const {Server} = require(path.join(SDK, 'server', 'index.js'));
const {StreamableHTTPServerTransport} = require(path.join(SDK, 'server', 'streamableHttp.js'));
const {ListToolsRequestSchema, CallToolRequestSchema} = require(path.join(SDK, 'types.js'));

// Synthetic, built at run time.
const TOKEN = ['fake', 'sentry', 'token', 'R'.repeat(40)].join('-');

// Sentry's MCP server, stateless, one transport per request: every request's JSON-RPC method is kept, and every tool
// call's name and arguments; find_organizations answers the organizations given, any other tool an empty list.
const ORGS_SEEN = [{slug: 'acme-example', regionUrl: 'https://us.sentry.io', webUrl: 'https://acme-example.sentry.io'},
  {slug: 'beta-example', regionUrl: 'https://us.sentry.io', webUrl: 'https://beta-example.sentry.io'}];
function standIn() {
  const requests = [];
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', async () => {
      let message;
      try { message = body !== '' ? JSON.parse(body) : undefined; } catch { message = undefined; }
      requests.push(message != null && typeof message.method === 'string' ? message.method : `${req.method} (no method)`);
      try {
        const mcp = new Server({name: 'sentry-stand-in', version: '0'}, {capabilities: {tools: {}}});
        mcp.setRequestHandler(ListToolsRequestSchema, async () => ({tools: REMOTE.tools.map((name) => ({name, inputSchema: {type: 'object'}}))}));
        mcp.setRequestHandler(CallToolRequestSchema, async (call) => {
          calls.push({name: call.params.name, arguments: call.params.arguments});
          if (call.params.name !== 'find_organizations') return {content: [{type: 'text', text: '[]'}]};
          const seen = {organizations: ORGS_SEEN, hasMore: false, nextCursor: null};
          return {content: [{type: 'text', text: JSON.stringify(seen)}], structuredContent: seen};
        });
        const transport = new StreamableHTTPServerTransport({sessionIdGenerator: undefined, enableJsonResponse: true});
        res.on('close', () => { transport.close(); mcp.close(); });
        await mcp.connect(transport);
        await transport.handleRequest(req, res, message);
      } catch {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      }
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({server, requests, calls, port: server.address().port})));
}

// The packed files (npm through node, so it runs on Windows too) with the remote moved, and a scenario that calls
// recentIssues.
function build(home) {
  const packs = path.join(home, 'packs');
  fs.mkdirSync(packs);
  const cli = /npm-cli\.c?js$/.test(process.env.npm_execpath || '') ? process.env.npm_execpath : null;
  const npm = cli ? [process.execPath, [cli]] : ['npm', []];
  const packed = spawnSync(npm[0], [...npm[1], 'pack', '--dry-run', '--json', '--ignore-scripts'], {cwd: REPO, encoding: 'utf8', shell: !cli && process.platform === 'win32'});
  assert.strictEqual(packed.status, 0, packed.error ? String(packed.error) : packed.stderr);
  const part = path.join(packs, 'ch-access-sentry');
  for (const {path: f} of JSON.parse(packed.stdout)[0].files) {
    fs.mkdirSync(path.dirname(path.join(part, f)), {recursive: true});
    fs.copyFileSync(path.join(REPO, f), path.join(part, f));
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(part, 'package.json'), 'utf8'));
  pkg.countinghouse.remotes.find((r) => r.name === 'sentry').url = URL_IN_COPY;
  fs.writeFileSync(path.join(part, 'package.json'), JSON.stringify(pkg));
  const sc = path.join(packs, 'required-probe-scenario');
  fs.mkdirSync(path.join(sc, 'handlers', 'probeService'), {recursive: true});
  fs.writeFileSync(path.join(sc, 'package.json'), JSON.stringify({name: 'required-probe-scenario', version: '0.0.0', license: 'Apache-2.0',
    countinghouse: {role: 'scenario', calls: ['ch-access-sentry/sentryService.recentIssues']}}));
  fs.writeFileSync(path.join(sc, 'api.json'), JSON.stringify({device: {friendlyName: 'required-probe-scenario', manufacturer: 'probe', modelDescription: 'A test probe.',
    serviceList: {'urn:probe:serviceID:probeService': {actionList: [{name: 'issues', description: 'Calls recentIssues.',
      input: {schema: '/probeService/issues/input'}, output: {schema: '/probeService/issues/output'}}]}}}}));
  fs.writeFileSync(path.join(sc, 'schema.json'), JSON.stringify({$schema: 'https://json-schema.org/draft/2020-12/schema', $id: '#/', type: 'object',
    probeService: {issues: {input: {type: 'object', additionalProperties: false}, output: {type: 'object'}}}}));
  fs.writeFileSync(path.join(sc, 'handlers', 'probeService', 'issues.js'),
    `'use strict';\nmodule.exports = async (input, ctx) => ({output: (await ctx.call('ch-access-sentry/sentryService.recentIssues', {projects: ['api'], days: 7})).output});\n`);
  return {packs, part, sc};
}

// The runtime over stdio, settings given by `flag` from `file`: -> {request, err(), stop}
function runtime(home, {packs, part, sc}, sentry, flag, file) {
  const allowance = path.join(home, 'remote-credentials.json');
  fs.writeFileSync(allowance, JSON.stringify({[ORIGIN]: [CREDENTIAL.env]}));
  const child = spawn(process.execPath, [ENTRY, '--workerThread', '--moduleSandbox', 'enforce', '--store', 'local',
    '--storePath', path.join(home, 'store'), '--modulePath', path.join(home, 'modules'), '--moduleDataPath', path.join(home, 'module_data'),
    '--modulesRoot', packs, '--loadModule', sc, '--partDir', part, '--requestTimeout', '30',
    '--remoteCredentials', allowance, flag, file, '--remoteOriginMap', `${ORIGIN}=http://127.0.0.1:${sentry.port}`],
  {env: {...process.env, [CREDENTIAL.env]: TOKEN, COUNTINGHOUSE_ACCEPTANCE: '1'}, stdio: ['pipe', 'pipe', 'pipe']});
  const done = new Promise((resolve) => { child.once('close', resolve); child.once('error', resolve); });
  let err = '';
  let partial = '';
  const waiting = new Map();
  let gone = null;
  const failAll = (e) => {
    gone = gone || e;
    for (const settle of waiting.values()) settle(null, gone);
    waiting.clear();
  };
  child.on('error', (e) => failAll(new Error(`the runtime could not run: ${e.message}`)));
  child.stdin.on('error', (e) => failAll(new Error(`writing to the runtime failed (${e.code}): ${err.slice(-2000)}`)));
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
  const stop = async () => {
    if (child.exitCode == null && child.signalCode == null) {
      child.stdin.end();
      child.kill();
    }
    const timer = setTimeout(() => child.kill('SIGKILL'), 10000);
    await done;
    clearTimeout(timer);
  };
  const open = async () => {
    await request('initialize', {protocolVersion: '2025-11-25', capabilities: {}, clientInfo: {name: 'required-probe', version: '0'}});
    child.stdin.write(JSON.stringify({jsonrpc: '2.0', method: 'notifications/initialized'}) + '\n');
  };
  // stderr is a pipe of its own: a line may arrive after an answer on stdout that followed it
  const errMatching = (re, ms = 10000) => new Promise((resolve) => {
    const deadline = Date.now() + ms;
    const check = () => { if (re.test(err) || Date.now() > deadline) resolve(err); else setTimeout(check, 50); };
    check();
  });
  return {request, open, err: () => err, errMatching, stop};
}

async function withRuntime(flag, settings, body) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-access-sentry-required-'));
  let sentry = null;
  let rt = null;
  try {
    sentry = await standIn();
    const built = build(home);
    const file = path.join(home, 'settings.json');
    fs.writeFileSync(file, JSON.stringify(settings));
    rt = runtime(home, built, sentry, flag, file);
    await rt.open();
    await body(rt, sentry);
  } finally {
    if (rt != null) await rt.stop();
    if (sentry != null) {
      sentry.server.closeAllConnections();
      await new Promise((resolve) => sentry.server.close(resolve));
    }
    fs.rmSync(home, {recursive: true, force: true});
  }
}

// ch-local's settings file: {version: 1, values}, a module's value as module.<package>.<setting>
const chLocalSettings = (values) => ({version: 1, values});
const issuesTool = (listed) => listed.result.tools.map((t) => t.name).find((t) => /issues/.test(t));

// A call with sentryOrg unset: Sentry is asked once, find_organizations with no argument; two organizations seen are
// the module's refusal, its code and both names as the scenario's caller gets them, and nothing more is called.
async function unsetCall(rt, sentry) {
  const listed = await rt.request('tools/list', {});
  assert.ok(listed.result != null && issuesTool(listed) != null, `${JSON.stringify(listed).slice(0, 800)} ${rt.err().slice(-2000)}`);
  const r = await rt.request('tools/call', {name: issuesTool(listed), arguments: {}});
  const meta = r.result != null && r.result._meta != null ? r.result._meta : {};
  assert.strictEqual(meta['countinghouse/code'], 'ORG_NOT_CHOSEN', `${JSON.stringify(r).slice(0, 800)} ${rt.err().slice(-2000)}`);
  const text = r.result.content.map((c) => c.text).join('\n');
  assert.ok(text.includes('`acme-example`') && text.includes('`beta-example`'), text);
  assert.deepStrictEqual(sentry.calls, [{name: 'find_organizations', arguments: {}}]);
}

test('under --settingsFile, as ch-local starts it, a call with sentryOrg unset asks Sentry for the organizations its token sees, and only that', {timeout: 120000}, async () => {
  await withRuntime('--settingsFile', chLocalSettings({}), unsetCall);
});

test('under --moduleSettings, an operator\'s file that leaves sentryOrg unset loads the module, and the call asks for the organizations only', {timeout: 120000}, async () => {
  await withRuntime('--moduleSettings', {}, async (rt, sentry) => {
    assert.ok(!/Module load failed/.test(rt.err()), rt.err().slice(-2000));
    await unsetCall(rt, sentry);
  });
});

test('under --settingsFile, with sentryOrg set, the same call reaches Sentry\'s tools', {timeout: 120000}, async () => {
  await withRuntime('--settingsFile', chLocalSettings({[`module.${PKG.name}.sentryOrg`]: 'acme-example'}), async (rt, sentry) => {
    const listed = await rt.request('tools/list', {});
    assert.ok(listed.result != null && issuesTool(listed) != null, `${JSON.stringify(listed).slice(0, 800)} ${rt.err().slice(-2000)}`);
    const r = await rt.request('tools/call', {name: issuesTool(listed), arguments: {}});
    const meta = r.result != null && r.result._meta != null ? r.result._meta : {};
    assert.notStrictEqual(meta['countinghouse/code'], 'SETTING_REQUIRED', JSON.stringify(r).slice(0, 800));
    assert.ok(sentry.requests.includes('tools/call'), `${JSON.stringify(sentry.requests)} ${JSON.stringify(r).slice(0, 800)}`);
    assert.deepStrictEqual(sentry.calls[0], {name: 'find_organizations', arguments: {query: 'acme-example'}});
  });
});
