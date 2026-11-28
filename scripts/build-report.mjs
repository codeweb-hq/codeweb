#!/usr/bin/env node
// codeweb report renderer: graph.json -> self-contained interactive report.html
//
// Usage:
//   node build-report.mjs [path/to/graph.json] [--out report.html] [--open]
//
// Reads a codeweb graph (see skills/codebase-anatomy/references/graph-schema.md), normalizes it
// (defaults, dangling-edge removal, computed stats), injects it into report-template.html, and
// writes a single self-contained HTML file. No network/CDN required.

import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { writeSidecars } from './lib/sidecars.mjs'; // finding #25: THE map-time sidecar trio writer (refresh reuses it)
import { atomicWrite, loadGraph, parseArgs } from './lib/cli.mjs';
import { findingBuckets, bucketsLine } from './lib/graph-ops.mjs'; // ACTIVATION A4: one triple, same numbers on every surface
import { findingContext, findingDecision, findingState } from './lib/finding-decision.mjs';
import { placementsSuppressed } from './lib/product-copy.mjs'; // CLI-21: the sponsor link is an ask

const USAGE = 'usage: build-report.mjs [path/to/graph.json] [--out report.html] [--no-md] [--open]';

const here = dirname(fileURLToPath(import.meta.url));

// finding 24: THE flag loop (lib/cli.mjs parseArgs) — the local copy treated unknown flags as
// positional paths (the exact bug class run.mjs's #5 fix closed); one policy now.
const { opts, pos } = parseArgs(process.argv.slice(2), {
  usage: USAGE,
  flags: {
    open: { type: 'bool', default: false },
    out: { type: 'string', default: null },
    'no-md': { type: 'bool', default: false },
  },
});
const args = { open: opts.open, out: opts.out, md: !opts['no-md'] };

// finding 24: one loader (arg -> CODEWEB_WS -> nearest .codeweb) — this file carried a
// near-verbatim copy of loadGraph's error handling; loadGraph also ran normalizeGraph
// (meta/array defaults, domain/role fills), so only the report-specific normalization remains.
const { graph, abs: graphPath } = loadGraph(pos[0], { usage: USAGE, trustRoot: false }); // writes the graph back; reads no source

// --- normalize (report-specific: dangling-edge drop + domain synthesis) ---
const ids = new Set(graph.nodes.map((n) => n.id));
const beforeEdges = graph.edges.length;
graph.edges = graph.edges.filter((e) => ids.has(e.from) && ids.has(e.to));
const droppedEdges = beforeEdges - graph.edges.length;

if (graph.domains.length === 0) {
  const counts = {};
  for (const n of graph.nodes) counts[n.domain] = (counts[n.domain] || 0) + 1;
  graph.domains = Object.entries(counts).map(([name, nodes]) => ({ name, nodes, summary: '' }));
}

// finding 5: this timestamp was the SOLE byte-difference between two identical runs. Honor
// SOURCE_DATE_EPOCH (the reproducible-builds convention) so CI can pin it and byte-compare
// graph.json across runs; without it, wall-clock as before.
const sde = Number(process.env.SOURCE_DATE_EPOCH);
graph.meta.generatedAt = Number.isFinite(sde) ? new Date(sde * 1000).toISOString() : new Date().toISOString();
graph.meta.stats = {
  files: new Set(graph.nodes.map((n) => n.file).filter(Boolean)).size,
  nodes: graph.nodes.length,
  edges: graph.edges.length,
  domains: graph.domains.length,
  overlaps: graph.overlaps.length,
};

// Persist the normalized graph back to disk so graph.json matches what the report renders:
// generatedAt, the computed meta.stats, default-filled domains, and the dangling-edge drop
// become part of the machine-readable artifact (they previously lived only in report.html/md).
// Minified, matching the upstream writers (cluster3.mjs / overlap.mjs).
atomicWrite(graphPath, JSON.stringify(graph));

// Spec P / finding #25: the map-time sidecar trio (brief.json, index-lite.json, similar-index.json),
// stamped against the FINAL graph.json bytes just written (mtime+size — the hooks stat, never parse,
// to check freshness). THE one writer now lives in lib/sidecars.mjs so refresh reuses it verbatim (a
// refresh used to leave all three stale until the next full map). Best-effort — never fails the map.
writeSidecars(graphPath, graph);

// --- render ---
const templatePath = join(here, 'report-template.html');
if (!existsSync(templatePath)) {
  console.error(`[codeweb] template missing: ${templatePath}`);
  process.exit(2); // #5: usage/IO
}
const template = readFileSync(templatePath, 'utf8');

// The report is self-contained and shareable (teammate, blog post, GitHub Pages), so it must not
// embed the absolute LOCAL source path. meta.root is only a disk pointer the query tools use to
// read bodies — graph.json on disk (written above) keeps it; the template renders meta.target,
// never meta.root. Strip it from the embedded copy without mutating the on-disk graph.
const embed = { ...graph, meta: { ...graph.meta } };
// SEC-17: the template concatenates these numbers into HTML without esc(), so a planted
// graph.json with `"line": "1<img onerror=…>"` used to execute. Embed only real numbers.
const numeric = (obj, keys) => {
  for (const k of keys) {
    if (!(k in obj)) continue;
    const x = typeof obj[k] === 'number' ? obj[k] : typeof obj[k] === 'string' && obj[k].trim() ? Number(obj[k]) : NaN;
    if (Number.isFinite(x)) obj[k] = x; else delete obj[k];
  }
  return obj;
};
const decisionContext = findingContext(graph);
embed.overlaps = graph.overlaps.map(finding => numeric({ ...finding, decision: findingDecision(finding, decisionContext) }, ['bodySim']));
embed.findingState = findingState(graph);
delete embed.meta.root;
// finding 5: generatedAt and the per-file/dir mtime stamps are dead weight the template never
// reads — and they made report.html differ across byte-identical inputs and fresh checkouts.
// Stripping them makes the shared artifact byte-deterministic for free. graph.json keeps all
// three (brief-core reads generatedAt; the staleness check reads sources/dirs).
delete embed.meta.generatedAt;
delete embed.meta.sources;
delete embed.meta.dirs;
// finding #36: the report template never reads these per-node/per-edge fields (grep-verified
// against report-template.html's read-set: nodes → id,label,domain,kind,role,file,line,loc,
// exports,summary; edges → from,to,weight), yet at scale they dominate report.html — per-node
// `t3` structural fingerprints run to ~kB each, so 16.8k nodes carry multiple MB of bytes the
// browser parses and discards. Strip them from the EMBEDDED copy with FRESH objects: `graph`
// is never mutated, so graph.json on disk (:68) and the sidecars (:74) — read by the editor
// lens, the MCP tools, and the hooks — keep every field. Embed-only slimming, ≥40% smaller.
embed.nodes = graph.nodes.map((n) => {
  const m = { ...n };
  delete m.t3; delete m.signature; delete m.complexity; delete m.maxDepth;
  return numeric(m, ['line', 'loc']);
});
embed.edges = graph.edges.map((e) => {
  const m = { ...e };
  delete m.kind;
  return numeric(m, ['weight']);
});

// Escape "<" so the JSON can live inside a <script type="application/json"> tag without ever
// forming "</script>". Inside JSON, "<" only appears within string values, where < is a
// valid escape that decodes back to "<".
const json = JSON.stringify(embed).replace(/</g, '\\u003c');

// Function replacement avoids String.replace's $-pattern interpretation in the payload.
// #8: a hosted report unfurls with a real title/description instead of a bare link. Only the
// TARGET LABEL and counts are embedded — never meta.root (the standing privacy invariant).
const escAttr = (x) => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const ogTitle = `codeweb — ${graph.meta.target || 'codebase'} map`;
const ogDesc = `${(graph.nodes || []).length} symbols · ${(graph.edges || []).length} edges · ${(graph.domains || []).length} areas · ${(graph.overlaps || []).length} findings — interactive structure map generated by codeweb.`;
// RETENTION R10: the report names the version that built it (deterministic per install — the
// byte-identity property is version-stable), so a shared report self-identifies being behind.
const PKG_VERSION = (() => { try { return JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')).version; } catch { return '0.0.0'; } })();
// SEC-17: a CSP that still lets the self-contained report work: inline styles, data: images, and
// only the template's own inline script(s), pinned by hash. Data never runs, even if a future
// template change forgets esc(). The graph JSON tag is not executable, so it needs no hash.
const scriptHashes = [...template.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  .map((m) => `'sha256-${createHash('sha256').update(m[1], 'utf8').digest('base64')}'`);
const csp = `default-src 'none'; script-src ${scriptHashes.join(' ')}; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'`;
const html = template
  .replace('<meta charset="utf-8">', `<meta charset="utf-8">\n<meta http-equiv="Content-Security-Policy" content="${csp}">`)
  .replace('<title>codeweb — system map</title>',
    `<title>${escAttr(ogTitle)}</title>\n<meta property="og:title" content="${escAttr(ogTitle)}">\n<meta property="og:description" content="${escAttr(ogDesc)}">\n<meta name="description" content="${escAttr(ogDesc)}">\n<meta property="og:type" content="website">\n<meta name="generator" content="codeweb v${escAttr(PKG_VERSION)}">`)
  .replace('__GRAPH_DATA__', () => json)
  // CLI-21: the footer's sponsor link is an ask, so CODEWEB_NO_PROMO / CODEWEB_NO_STATS remove it.
  // The attribution around it stays. The embedded graph escapes `<`, so only the template's own
  // footer can match.
  .replace(/<span data-promo>[\s\S]*?<\/span>/g, (m) => (placementsSuppressed() ? '' : m));

const outPath = args.out ? resolve(args.out) : join(dirname(graphPath), 'report.html');
atomicWrite(outPath, html);

const s = graph.meta.stats;
console.log(`[codeweb] wrote ${outPath}`);
console.log(
  `[codeweb] ${s.nodes} nodes, ${s.edges} edges, ${s.domains} domains — ${bucketsLine(findingBuckets(graph.overlaps))}` +
    (droppedEdges ? ` (dropped ${droppedEdges} dangling edges)` : '')
);
console.log(`[codeweb] updated ${graphPath} (meta.generatedAt + meta.stats persisted)`);

if (args.md) {
  const mdPath = join(dirname(outPath), 'report.md');
  atomicWrite(mdPath, buildMermaid(embed));
  console.log(`[codeweb] wrote ${mdPath}`);
}

if (args.open) {
  // SEC-05: the path is one argv entry, never shell text. A shell expanded `$(...)` in a target
  // directory name. Windows uses explorer.exe, not `cmd /c start`: cmd re-parses its command
  // line, so `&` in a path would run a command. explorer.exe exits 1 even on success, which the
  // best-effort catch absorbs.
  const [cmd, ...cmdArgs] =
    process.platform === 'win32' ? ['explorer.exe', outPath]
      : process.platform === 'darwin' ? ['open', outPath]
        : ['xdg-open', outPath];
  try {
    execFileSync(cmd, cmdArgs, { stdio: 'ignore' });
  } catch {
    /* opening is best-effort */
  }
}

// --- Mermaid / markdown fallback (renders on GitHub, no JS) ---
function mmId(s) { return 'd_' + String(s).replace(/[^A-Za-z0-9_]/g, '_'); }
function mdText(value, max = 1000) {
  return String(value ?? '').slice(0, max).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/[\r\n]/g, ' ').replace(/([\\`*_[\]{}])/g, '\\$1');
}
function buildMermaid(g) {
  const byId = new Map((g.nodes || []).map((n) => [n.id, n]));
  const m = g.meta || {}, st = m.stats || {};
  const out = [
    '# codeweb — system map (static)',
    '',
    '> Auto-generated by codeweb. Open `report.html` for the interactive version.',
    '',
    `**Target:** ${mdText(m.target || '?')}${m.mode ? ' · ' + mdText(m.mode) : ''}  ·  ` +
      `${st.nodes || 0} nodes · ${st.edges || 0} edges · ${st.domains || 0} domains · ${st.overlaps || 0} overlaps` +
      `${m.engine ? '  ·  engine: ' + mdText(m.engine) : ''}`,
    '',
    '## Domain graph',
    '',
    '```mermaid',
    'flowchart LR',
  ];
  const cnt = {};
  (g.nodes || []).forEach((n) => { cnt[n.domain] = (cnt[n.domain] || 0) + 1; });
  const domains = (g.domains && g.domains.length ? g.domains.map((d) => d.name) : Object.keys(cnt));
  domains.forEach((d) => out.push(`  ${mmId(d)}["${mdText(d).replace(/"/g, '&quot;')} (${cnt[d] || 0})"]`));
  const agg = new Map();
  (g.edges || []).forEach((e) => {
    const a = byId.get(e.from), b = byId.get(e.to);
    if (!a || !b || a.domain === b.domain) return;
    const k = a.domain < b.domain ? a.domain + '|' + b.domain : b.domain + '|' + a.domain;
    agg.set(k, (agg.get(k) || 0) + (e.weight || 1));
  });
  for (const [k, w] of agg) { const p = k.split('|'); out.push(`  ${mmId(p[0])} ===|${w}| ${mmId(p[1])}`); }
  out.push('```', '', '## Finding review', '', g.findingState.message, '');
  const ov = g.overlaps || [];
  if (!ov.length) { out.push('_None recorded._', ''); }
  else {
    const rank = { high: 0, medium: 1, low: 2 };
    ov.filter(o => o.confidence !== 'refuted').slice().sort((a, b) => (rank[a.confidence] == null ? 3 : rank[a.confidence]) - (rank[b.confidence] == null ? 3 : rank[b.confidence])).slice(0, 40)
      .forEach((o, i) => {
        const d = o.decision;
        out.push(`### ${i + 1}. ${mdText(o.title || '(untitled)')}`, '');
        out.push(`- **Body-match confidence:** ${d.confidence}`);
        out.push(`- **Action priority:** ${d.priority}`);
        out.push(`- **Effort:** ${d.effort} until review`);
        out.push(`- **Reason:** ${mdText(d.reason)}`);
        out.push(`- **Next step:** ${mdText(d.nextStep)}`);
        if (o.evidence) out.push(`- **Evidence:** ${mdText(o.evidence)}`);
        out.push(`- **Source locations:** ${d.sources.map(s => mdText(s.location)).join(', ') || 'unavailable'}${d.sourcesOmitted ? ` (+${d.sourcesOmitted} more or unresolved)` : ''}`);
        out.push(`- **Recorded callers:** ${d.callers.map(s => mdText(s.location)).join(', ') || 'none recorded'}${d.callersOmitted ? ` (+${d.callersOmitted} more)` : ''}`);
        out.push(`- **Caller limits:** ${d.callerLimit}`);
        out.push('', '**Agent task**', '', mdText(d.agentTask, 12000), '');
        out.push('**Existing exception action**', '', '`' + d.exceptionCommand + '`', '', d.exceptionGuidance);
        out.push('');
      });
    if (ov.length > 40) out.push('Only the first 40 findings are shown. Inspect graph.json for all recorded findings.', '');
  }
  return out.join('\n');
}
