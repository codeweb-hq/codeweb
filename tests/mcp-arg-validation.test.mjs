// MCP-02 / MCP-03 / MCP-18 / MCP-23: the MCP server validates what it is sent, from the same
// schema it publishes, and no malformed request can take the server down.
//
// MCP-02 (P1): only required args were type-checked. {graph: 123} reached path.resolve() and the
//   uncaught TypeError ended the stdio process, so all 28 tools vanished for the session.
// MCP-03 (P1): find_similar {body: 1} handed a number to child.stdin.end(); the throw was swallowed,
//   stdin never closed, the child blocked on readFileSync(0) until the 120 s kill, and three such
//   calls held every global reader slot.
// MCP-18 (P2): inputSchema did not say what the handler enforced (no additionalProperties:false,
//   required:[] where the handler demands one-of, `number` where strings were coerced).
// MCP-23 (P3): malformed JSON-RPC frames (wrong jsonrpc, no method, object id) were served.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { tmpDir, cleanup, writeTree, runNode, script } from './helpers.mjs';
import { startServer, initServer } from './mcp-harness.mjs';
import * as server from '../scripts/mcp-server.mjs';
import { createWorkspaceQueue } from '../scripts/lib/mcp-queue.mjs';

const { TOOLS } = server;

let EMPTY, REPO, GP;
before(() => {
  EMPTY = tmpDir('codeweb-argval-empty-'); // no graph anywhere: validation must answer first
  REPO = tmpDir('codeweb-argval-repo-');
  writeTree(REPO, {
    'src/a.js': 'export function sumList(xs) {\n  let s = 0;\n  for (const x of xs) s += x;\n  return s;\n}\nexport function runA(xs) { return sumList(xs); }\n',
    'src/b.js': 'import { sumList } from "./a.js";\nexport function runB(xs) { return sumList(xs) * 2; }\n',
  });
  const m = runNode(script('run.mjs'), [REPO, '--out-dir', join(REPO, '.codeweb')]);
  assert.equal(m.status, 0, `fixture map failed: ${m.stderr}`);
  GP = join(REPO, '.codeweb', 'graph.json');
});
after(() => { cleanup(EMPTY); cleanup(REPO); });

const textOf = (m) => (m?.result?.content || []).map((c) => c.text).join('\n');
const call = (id, name, args) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });

// Minimal valid arguments per tool, so the only thing wrong in a call is the value under test.
const BASE = { symbol: 'sumList', query: 'sum list', calls: 'src/a.js:sumList', changed: 'src/a.js', merge: 'src/a.js:sumList,src/b.js:runB' };
const baseArgs = (t) => {
  const a = Object.fromEntries(t.need.map((k) => [k, BASE[k]]));
  if (t.name === 'codeweb_find_similar') a.signature = 'function sumList(xs)';
  if (t.name === 'codeweb_annotate') a.list = true;
  if (t.name === 'codeweb_simulate') a.delete = 'src/b.js:runB';
  return a;
};

// JSON type of a value as JSON Schema names it.
const jsonType = (v) => v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v;

test('MCP-02: every wrong-typed property on every tool is an isError result naming the argument and type; ping still answers', async () => {
  const h = startServer({ cwd: EMPTY, env: { CODEWEB_NO_AUTOREFRESH: '1', CODEWEB_WS: '' } });
  try {
    await initServer(h);
    const tools = (await (h.send({ jsonrpc: '2.0', id: 'list', method: 'tools/list' }), h.reply('list'))).result.tools;
    const cases = [];
    let id = 1;
    for (const t of tools) {
      const spec = TOOLS.find((x) => x.name === t.name);
      for (const [prop, ps] of Object.entries(t.inputSchema.properties)) {
        const probes = [7, { a: 1 }, ['x'], true];
        if (ps.type === 'integer' || ps.type === 'number') probes.push(1.5, '5', [5]);
        for (const v of probes) {
          if (valid({ type: ps.type }, v)) continue; // a right-typed value is not a probe
          cases.push({ id: id++, tool: t.name, prop, value: v, expected: [].concat(ps.type)[0] });
          h.send(call(id - 1, t.name, { ...baseArgs(spec), [prop]: v }));
        }
      }
    }
    assert.ok(cases.length > 200, `the probe covers the whole catalog (got ${cases.length})`);
    h.send({ jsonrpc: '2.0', id: 'ping-after', method: 'ping' });
    const ping = await h.reply('ping-after', 30_000);
    assert.deepEqual(ping.result, {}, 'the server is alive after every malformed call');
    const failures = [];
    for (const c of cases) {
      const m = await h.reply(c.id, 30_000).catch(() => null);
      const text = textOf(m);
      const label = `${c.tool} {${c.prop}: ${JSON.stringify(c.value)}}`;
      if (!m) { failures.push(`${label}: no reply`); continue; }
      if (m.result?.isError !== true) { failures.push(`${label}: not isError (${JSON.stringify(m).slice(0, 160)})`); continue; }
      if (!text.includes(c.prop)) failures.push(`${label}: error does not name the argument: ${text}`);
      if (!new RegExp(c.expected === 'number' ? 'number|integer' : c.expected).test(text)) failures.push(`${label}: error does not name the expected type ${c.expected}: ${text}`);
    }
    assert.deepEqual(failures, [], `${failures.length} malformed calls were not refused cleanly`);
  } finally {
    h.close();
    await Promise.race([h.exited, new Promise((r) => setTimeout(r, 5000))]);
    try { h.child.kill('SIGKILL'); } catch { /* gone */ }
  }
});

// QA-07: no wall-clock assertions. A wedged reader slot waits ~120 s, so the reply deadlines below
// (5 s and 20 s) already fail the regression; elapsed-ms budgets on top of them only flaked under load.
test('MCP-03: find_similar {body: 1} is refused and a following spawned call still runs (no wedged reader slot)', async () => {
  const h = startServer({ cwd: REPO, env: { CODEWEB_NO_AUTOREFRESH: '1' } });
  try {
    await initServer(h);
    h.sendBurst([1, 2, 3].map((n) => call(n, 'codeweb_find_similar', { graph: GP, body: 100 + n })));
    for (const n of [1, 2, 3]) {
      const m = await h.reply(n, 5000);
      assert.equal(m.result?.isError, true, `body:${100 + n} is refused`);
      assert.match(textOf(m), /body/);
    }
    h.send(call(4, 'codeweb_hotspots', { graph: GP }));
    const hot = await h.reply(4, 20_000); // a wedged reader slot waits ~120 s and misses this deadline
    assert.notEqual(hot.result?.isError, true, textOf(hot));
  } finally {
    h.close();
    await Promise.race([h.exited, new Promise((r) => setTimeout(r, 5000))]);
    try { h.child.kill('SIGKILL'); } catch { /* gone */ }
  }
});

test('MCP-03: runChild ends stdin and kills the child when writing input throws, instead of waiting for the timeout', async () => {
  const dir = tmpDir('codeweb-argval-child-');
  try {
    const reader = join(dir, 'reader.mjs');
    writeFileSync(reader, "import { readFileSync } from 'node:fs';\nprocess.stdout.write(JSON.stringify({ got: readFileSync(0, 'utf8') }));\n");
    const q = createWorkspaceQueue({ trace: () => {}, begin: () => {}, end: () => {} });
    const run = (input) => new Promise((resolve) => {
      q.enqueueChild('x', { kind: 'reader', key: dir, tool: 't', bin: reader, argv: [], stdio: ['pipe', 'pipe', 'pipe'], input, timeoutMs: 60_000,
        onSettle: (r) => resolve(r) });
    });
    const bad = await run(5); // a non-string input makes child.stdin.end() throw synchronously
    assert.equal(bad.timedOut, false, 'settled by the write failure, not the 60 s timeout');
    assert.notEqual(bad.code, 0, 'a failed input write is a failed run, never a success');
    assert.match(bad.errBuf, /input/i, 'the failure says the input could not be written');
    const none = await run(undefined); // piped stdin with no input still gets EOF
    assert.equal(none.timedOut, false, 'stdin without input still ends (EOF, not the 60 s timeout)');
    assert.deepEqual(JSON.parse(none.out), { got: '' });
  } finally { cleanup(dir); }
});

test('MCP-23: malformed JSON-RPC frames get -32600; a valid ping still answers', async () => {
  const h = startServer({ cwd: EMPTY });
  try {
    h.sendRaw(JSON.stringify({ jsonrpc: '2.0', id: 2 }));
    h.sendRaw(JSON.stringify({ jsonrpc: '1.0', id: 3, method: 'ping' }));
    h.sendRaw(JSON.stringify({ id: 4, method: 'ping' }));
    h.sendRaw(JSON.stringify({ jsonrpc: '2.0', id: 5, method: 7 }));
    h.sendRaw(JSON.stringify({ jsonrpc: '2.0', id: { x: 1 }, method: 'ping' }));
    h.sendRaw(JSON.stringify({ jsonrpc: '2.0', id: [6], method: 'ping' }));
    h.sendRaw(JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'codeweb_brief', arguments: ['x'] } }));
    h.sendRaw(JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'ping' }));
    const ping = await h.reply(9);
    assert.deepEqual(ping.result, {});
    for (const id of [2, 3, 4, 5]) {
      const m = await h.reply(id);
      assert.equal(m.error?.code, -32600, `id ${id}: ${JSON.stringify(m)}`);
      assert.equal(m.result, undefined);
    }
    const nullIds = h.responses().filter((m) => m.id === null && m.error?.code === -32600);
    assert.equal(nullIds.length, 2, 'an id of the wrong type is answered with id null');
    const args = await h.reply(8);
    assert.equal(args.error?.code, -32602, 'arguments that are not an object are invalid params');
    assert.match(args.error.message, /arguments/);
  } finally {
    h.close();
    await Promise.race([h.exited, new Promise((r) => setTimeout(r, 5000))]);
  }
});

test('MCP-02: a throw inside request handling answers -32603 for that id instead of ending the server', () => {
  const sent = [];
  const write = process.stdout.write;
  process.stdout.write = (chunk, ...rest) => {
    if (typeof chunk === 'string' && chunk.startsWith('{"jsonrpc"')) { sent.push(JSON.parse(chunk)); return true; }
    return write.call(process.stdout, chunk, ...rest);
  };
  try {
    const msg = { jsonrpc: '2.0', id: 41, method: 'tools/call' };
    Object.defineProperty(msg, 'params', { enumerable: true, get() { throw new Error('boom'); } });
    assert.doesNotThrow(() => server.handleMessage(msg));
    server.handleMessage({ jsonrpc: '2.0', id: 42, method: 'ping' });
  } finally { process.stdout.write = write; }
  const err = sent.find((m) => m.id === 41);
  assert.equal(err?.error?.code, -32603, JSON.stringify(sent));
  assert.doesNotMatch(err.error.message, /at .*\.mjs:\d+/, 'no stack trace in the reply');
  assert.deepEqual(sent.find((m) => m.id === 42)?.result, {}, 'the next request is served');
});

// ---- MCP-18: the published inputSchema IS the handler's contract ------------------------------
// An independent, deliberately small JSON Schema validator (the keywords the server may emit; the
// test fails if the server emits any other keyword, so this oracle can never be silently partial).
const KEYWORDS = new Set(['type', 'properties', 'required', 'additionalProperties', 'enum', 'const', 'pattern',
  'minimum', 'maximum', 'minLength', 'maxLength', 'anyOf', 'oneOf', 'not', 'dependentRequired', 'dependentSchemas', 'description']);
function keywordsOf(s, out = new Set()) {
  if (!s || typeof s !== 'object') return out;
  for (const [k, v] of Object.entries(s)) {
    out.add(k);
    if (k === 'properties' || k === 'dependentSchemas') for (const sub of Object.values(v)) keywordsOf(sub, out);
    else if (k === 'anyOf' || k === 'oneOf') v.forEach((sub) => keywordsOf(sub, out));
    else if (k === 'not') keywordsOf(v, out);
  }
  return out;
}
function valid(s, v) {
  if (s.type !== undefined && ![].concat(s.type).some((t) => t === jsonType(v) || (t === 'number' && typeof v === 'number'))) return false;
  if (s.enum && !s.enum.some((e) => e === v)) return false;
  if ('const' in s && s.const !== v) return false;
  if (typeof v === 'string') {
    if (s.minLength !== undefined && v.length < s.minLength) return false;
    if (s.maxLength !== undefined && v.length > s.maxLength) return false;
    if (s.pattern !== undefined && !new RegExp(s.pattern, 'u').test(v)) return false;
  }
  if (typeof v === 'number') {
    if (s.minimum !== undefined && v < s.minimum) return false;
    if (s.maximum !== undefined && v > s.maximum) return false;
  }
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const has = (k) => Object.hasOwn(v, k);
    for (const k of s.required || []) if (!has(k)) return false;
    for (const [k, sub] of Object.entries(s.properties || {})) if (has(k) && !valid(sub, v[k])) return false;
    if (s.additionalProperties === false) for (const k of Object.keys(v)) if (!Object.hasOwn(s.properties || {}, k)) return false;
    for (const [k, deps] of Object.entries(s.dependentRequired || {})) if (has(k) && deps.some((d) => !has(d))) return false;
    for (const [k, sub] of Object.entries(s.dependentSchemas || {})) if (has(k) && !valid(sub, v)) return false;
  }
  if (s.anyOf && !s.anyOf.some((sub) => valid(sub, v))) return false;
  if (s.oneOf && s.oneOf.filter((sub) => valid(sub, v)).length !== 1) return false;
  if (s.not && valid(s.not, v)) return false;
  return true;
}

// Seeded PRNG so the generated corpus is the same on every run.
function prng(seed) { return () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; }; }
const HEX = 'a'.repeat(64);
const POOL = {
  string: ['x', '', '   ', 'task1', HEX, 'callers', 'added', 'windows', 'full', 'domain', 'bad task!', 'A'.repeat(64), 'y'.repeat(8193)],
  integer: [0, 3, 1.5, -1, '5', 2 ** 60],
  boolean: [true, false, 'true'],
  any: [7, null, {}, []],
};
const poolFor = (ps) => [...(POOL[[].concat(ps.type)[0]] || []), ...(ps.enum || []), ...('const' in ps ? [ps.const] : []), ...POOL.any];

test('MCP-18: every inputSchema root is plain, closes its properties, and has exact types', () => {
  // The Anthropic API answers 400 for root anyOf/oneOf/allOf (anthropics/claude-code#5973) and
  // current Claude Code silently drops such a tool; nothing documents the other root keywords.
  const ROOT = ['type', 'properties', 'required', 'additionalProperties'];
  for (const t of TOOLS) {
    const s = server.inputSchemaOf(t);
    assert.deepEqual(Object.keys(s).filter((k) => !ROOT.includes(k)), [], `${t.name}: the root holds only ${ROOT.join(', ')}`);
    for (const k of ['oneOf', 'anyOf', 'allOf', 'not', 'if', 'then', 'else', 'dependentRequired', 'dependentSchemas']) {
      assert.ok(!(k in s), `${t.name}: no root ${k}`);
    }
    assert.equal(s.type, 'object');
    assert.equal(s.additionalProperties, false, `${t.name} rejects unknown keys in its schema too`);
    const unknown = [...keywordsOf(s)].filter((k) => !KEYWORDS.has(k) && !Object.hasOwn(s.properties, k));
    assert.deepEqual(unknown, [], `${t.name} emits only keywords this oracle checks`);
    for (const [k, ps] of Object.entries(s.properties)) {
      assert.ok(['string', 'integer', 'boolean'].includes(ps.type), `${t.name}.${k} has an exact scalar type (got ${ps.type})`);
    }
  }
  const tool = (n) => TOOLS.find((t) => t.name === n);
  // Cross-argument rules are enforced by the server and stated in the description.
  for (const [n, says] of [['codeweb_find_similar', /signature.*or.*body/], ['codeweb_simulate', /exactly one of .*delete.*merge.*move/],
    ['codeweb_annotate', /suppress.*list:true/], ['codeweb_refresh', /not both/], ['codeweb_reading_order', /scope.*value/]]) {
    assert.match(tool(n).description, says, `${n} says its argument rule`);
    assert.ok(tool(n).argRules, `${n} carries the rule the server enforces`);
  }
  assert.notEqual(server.validateToolArgs(tool('codeweb_find_similar'), {}), null, 'find_similar needs signature or body');
  assert.notEqual(server.validateToolArgs(tool('codeweb_simulate'), { delete: 'a', merge: 'b' }), null, 'simulate takes exactly one mode');
  assert.notEqual(server.validateToolArgs(tool('codeweb_annotate'), { list: false }), null, 'annotate needs suppress or list:true');
  const gate = server.inputSchemaOf(tool('codeweb_review')).properties.gate.description;
  assert.doesNotMatch(gate, /isError-style/, 'gate failures are not isError results');
  assert.match(gate, /verdict\.ok:false/, 'gate names the real failure signal');
});

// The oracle is the published inputSchema plus the tool's unpublished cross-argument rules
// (tool-specs.mjs RULES, which clients cannot take at the schema root).
test('MCP-18: the handler agrees with a JSON Schema validator over inputSchema + its argument rules on a generated corpus, for every tool', () => {
  const rand = prng(1802);
  const disagreements = [];
  let total = 0;
  const acceptedBy = new Map();
  for (const t of TOOLS) {
    const s = server.inputSchemaOf(t);
    const props = Object.keys(s.properties);
    const corpus = [];
    const base = baseArgs(t);
    corpus.push({}, base, { ...base, bogus: 1 });
    for (const k of props) for (const v of poolFor(s.properties[k])) corpus.push({ ...base, [k]: v }); // single mutations
    // Every subset of the arguments a cross-argument rule mentions, with right-typed values (first
    // and last of each pool), so each rule's boundary is hit, not just sampled.
    const ruled = props.filter((k) => JSON.stringify(t.argRules || {}).includes(`"${k}"`)).slice(0, 12);
    for (let mask = 0; mask < (1 << ruled.length); mask++) {
      for (const end of [0, 1]) {
        const a = { ...base };
        ruled.forEach((k, i) => {
          if (!(mask & (1 << i))) { delete a[k]; return; }
          const right = poolFor(s.properties[k]).filter((v) => valid(s.properties[k], v));
          a[k] = end ? right[right.length - 1] : right[0];
        });
        corpus.push(a);
      }
    }
    for (let i = 0; i < 1500; i++) { // random combinations, biased toward right-typed values
      const a = {};
      for (const k of props) {
        if (rand() < 0.55) continue;
        const ps = s.properties[k];
        const right = poolFor(ps).filter((v) => valid(ps, v));
        const pick = (rand() < 0.8 && right.length) ? right : poolFor(ps);
        a[k] = pick[Math.floor(rand() * pick.length)];
      }
      corpus.push(rand() < 0.5 ? { ...base, ...a } : a);
    }
    for (const args of corpus) {
      total++;
      // Documented leniency: null on an optional argument means absent (MCP bridges send it).
      const asSent = Object.fromEntries(Object.entries(args).filter(([k, v]) => !(v === null && !t.need.includes(k))));
      const schemaOk = valid(s, asSent) && valid(t.argRules || {}, asSent);
      const handlerProblem = server.validateToolArgs(t, structuredClone(args));
      if (schemaOk) acceptedBy.set(t.name, (acceptedBy.get(t.name) || 0) + 1);
      if (schemaOk !== (handlerProblem === null)) {
        disagreements.push(`${t.name} ${JSON.stringify(args)}: schema ${schemaOk ? 'accepts' : 'rejects'}, handler ${handlerProblem === null ? 'accepts' : `rejects (${handlerProblem})`}`);
      }
    }
  }
  assert.ok(total > 28 * 1500, `corpus size ${total}`);
  for (const t of TOOLS) assert.ok((acceptedBy.get(t.name) || 0) >= 20, `${t.name}: the corpus exercises accepted calls too (${acceptedBy.get(t.name) || 0})`);
  assert.deepEqual(disagreements.slice(0, 15), [], `${disagreements.length} schema/handler disagreements`);
});

// ---- verifier round 1: long strings, null optionals, the single rule source ----------------------

// QA-07: deterministic instead of timed. A 200k-char query is over the 8192-character string cap,
// so it is refused by validation before it reaches splitIdent; splitIdent's own linearity is pinned
// in tests/find-split-ident.test.mjs. The server then still answers a ping.
test('ReDoS: a 200k-char query is refused by the length cap and a following ping answers', async () => {
  const h = startServer({ cwd: REPO, env: { CODEWEB_NO_AUTOREFRESH: '1' } });
  try {
    await initServer(h);
    h.send(call(1, 'codeweb_find', { graph: GP, query: 'A'.repeat(200_000) }));
    h.send({ jsonrpc: '2.0', id: 'ping', method: 'ping' });
    const m = await h.reply(1, 60_000);
    assert.equal(m.result?.isError, true, `the over-cap query is refused: ${JSON.stringify(m).slice(0, 160)}`);
    assert.match(textOf(m), /query/, 'the refusal names the argument');
    assert.deepEqual((await h.reply('ping', 5000)).result, {});
  } finally {
    h.close();
    await Promise.race([h.exited, new Promise((r) => setTimeout(r, 5000))]);
    try { h.child.kill('SIGKILL'); } catch { /* gone */ }
  }
});

test('MCP-02: null on an OPTIONAL argument means absent; null on a required argument is missing', () => {
  const tool = (n) => TOOLS.find((t) => t.name === n);
  assert.equal(server.validateToolArgs(tool('codeweb_callers'), { symbol: 'x', graph: null, limit: null, full: null }), null);
  assert.equal(server.validateToolArgs(tool('codeweb_context'), { symbol: 'x', task: null, captureEvidence: null }), null, 'a null evidence key does not switch on evidence mode');
  assert.match(server.validateToolArgs(tool('codeweb_callers'), { symbol: null }), /missing required argument: symbol/);
  assert.match(server.validateToolArgs(tool('codeweb_find_similar'), { signature: null }), /signature.*body/, 'a null alternative does not satisfy at-least-one-of');
});

test('MCP-18: argRules is the single source of the cross-argument rules, and its messages read as corrections', () => {
  const v = (n, a) => server.validateToolArgs(TOOLS.find((t) => t.name === n), a);
  const MODES = 'pass exactly one of `delete` (symbol), `merge` (id1,id2,…), or `move` (symbol, with `to`: target file)';
  for (const [n, args, msg] of [
    ['codeweb_find_similar', {}, 'pass `signature` (a candidate signature) or `body` (a code snippet)'],
    ['codeweb_simulate', {}, MODES],
    ['codeweb_simulate', { delete: 'a', merge: 'b,c' }, MODES],
    ['codeweb_simulate', { move: 'a' }, '`move` needs `to`'],
    ['codeweb_annotate', { list: false }, 'pass `suppress` (a finding fingerprint, from codeweb_deadcode/overlap output) or list:true'],
    ['codeweb_refresh', { snapshot: true, baseline: true }, 'choose baseline:true BEFORE editing or snapshot:true AFTER editing, not both'],
    ['codeweb_reading_order', { scope: 'domain' }, 'scope needs `value` (the domain name, file path, or symbol) — without it the answer would cover the whole repo'],
    ['codeweb_reading_order', { value: 'lib' }, '`value` needs `scope` (domain | file | symbol) to say what kind of value it is'],
    // Evidence modes answer with the contract shared with the CLI (lib/evidence-args.mjs) first.
    ['codeweb_review', { changed: 'a.js', evidenceReceipt: HEX }, 'evidence requires task: 1–64 ASCII letters, digits, underscores or hyphens'],
  ]) assert.equal(v(n, args), msg, `${n} ${JSON.stringify(args)}`);
  for (const [n, args] of [['codeweb_simulate', { move: 'a', to: 'b.js' }], ['codeweb_refresh', { snapshot: true, baseline: false }],
    ['codeweb_reading_order', { scope: 'domain', value: 'lib' }], ['codeweb_annotate', { list: true }], ['codeweb_find_similar', { body: 'x' }]]) {
    assert.equal(v(n, args), null, `${n} ${JSON.stringify(args)} is accepted`);
  }
  for (const t of TOOLS) assert.equal(t.valid, undefined, `${t.name} has no worded copy of its rules`);
});

test('MCP-02: in-process string arguments are capped at 8192 characters, before any pattern runs', () => {
  const tool = (n) => TOOLS.find((t) => t.name === n);
  for (const t of TOOLS) {
    for (const [k, p] of Object.entries(server.inputSchemaOf(t).properties)) {
      if (p.type !== 'string') continue;
      if (k === 'body' || k === 'signature') assert.equal(p.maxLength, undefined, `${t.name}.${k} goes to a child and stays uncapped`);
      else assert.equal(p.maxLength, 8192, `${t.name}.${k} publishes maxLength 8192`);
    }
  }
  assert.match(server.validateToolArgs(tool('codeweb_find'), { query: 'A'.repeat(8193) }), /argument query must be at most 8192 characters/);
  assert.equal(server.validateToolArgs(tool('codeweb_find'), { query: 'A'.repeat(8192) }), null);
  // `task` carries a pattern: the length refusal must come first, so no regex ever sees the oversized value.
  assert.match(server.validateToolArgs(tool('codeweb_context'), { symbol: 'x', task: 'A'.repeat(8193) }), /argument task must be at most 8192 characters/);
});
