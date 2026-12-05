import { scopedCompleteness, changeScope, INCOMPLETE_STEP, PRE_EXISTING_STEP } from './analysis-completeness.mjs';
// lib/diff-core.mjs — the structural delta + regression verdict between two PARSED graph snapshots.
// Lifted from diff.mjs (finding #33) so the MCP codeweb_diff fast path can serve it IN-PROCESS from
// cachedGraph (the after side) instead of booting node + parsing two graphs per call (131–136 ms
// @1.2k; ~500 ms at 16k) in the refresh→diff loop the INSTRUCTIONS prescribe per edit. detectRenames
// is #28's ambient-state-free matcher, moved here VERBATIM (byId maps, hoisted/memoized/capped
// shingles, the renameCheck cap marker) — not re-derived. diffGraphs takes two normalized graphs plus
// optional prebuilt indexes (the after side's index is already cached) and names, and returns
// { payload, code } — the exact payload/exit diff.mjs --json emits (0 ok / 1 regressions).

import { buildIndex, fileCycles, cycleDelta, orphans, edgeKey, gateVerdict, roleOf, isTestFile } from './graph-ops.mjs';
import { jaccard, capBody, tokenize, shingles } from './shingles.mjs'; // finding #28: body cap for long-body rename shingling
import { sha1 } from './hash.mjs';
import { structuralShingles } from './skeleton.mjs'; // rename detection: a rename IS a Type-2 clone
import { sourceReader } from './cli.mjs';

export const RENAME_CAP = 200; // rename detection is O(removed × added); skip (with a surfaced renameCheck) above this
// OPS-03: an added function or method of at least COPY_MIN_LOC lines is a copy, whatever its name,
// when its body matches another mapped body at COPY_SIM token similarity (a pasted body; stricter
// than overlap's 0.6 band because no shared name corroborates it) or at TYPE2_SIM structural
// similarity (the same code with identifiers renamed; detectRenames' bar). Bodies under
// COPY_MIN_SHINGLES token shingles are too small to call. The pass runs only while the added set is
// within RENAME_CAP, so its cost follows the size of the change.
export const COPY_MIN_LOC = 5, COPY_MIN_SHINGLES = 20, COPY_SIM = 0.8, TYPE2_SIM = 0.85;

/**
 * OPS-03: for each added id, the most similar other function body in `graph` that clears the copy
 * bar, as { id, dupOf, sim, basis: 'token'|'structure' }. Nested functions never pair with the
 * function that contains them. Bodies come from `reader` (sourceReader).
 */
export function findCopies(graph, ix, addedIds, reader) {
  const eligible = (n) => n && (n.kind === 'function' || n.kind === 'method') && !isTestFile(n.file) && (n.loc || 0) >= COPY_MIN_LOC;
  const memo = new Map();
  const sets = (n) => {
    if (!memo.has(n.id)) {
      const body = reader.bodyOf(n);
      const capped = body == null ? null : capBody(body);
      const tok = capped == null ? null : shingles(capped);
      memo.set(n.id, tok && tok.size >= COPY_MIN_SHINGLES ? { tok, skel: structuralShingles(capped, 3) } : null);
    }
    return memo.get(n.id);
  };
  const nested = (a, b) => a.file === b.file && a.line <= b.line + (b.loc || 1) - 1 && b.line <= a.line + (a.loc || 1) - 1;
  const pool = graph.nodes.filter(eligible);
  const out = [];
  for (const id of addedIds) {
    const n = ix.byId.get(id);
    if (!eligible(n)) continue;
    const mine = sets(n);
    if (!mine) continue;
    let best = null;
    for (const o of pool) {
      if (o.id === id || nested(n, o)) continue;
      const ratio = Math.min(n.loc, o.loc) / Math.max(n.loc, o.loc);
      if (ratio < 0.5) continue; // a copy keeps roughly its length
      const theirs = sets(o);
      if (!theirs) continue;
      const tok = jaccard(mine.tok, theirs.tok);
      const skel = tok >= COPY_SIM ? null : jaccard(mine.skel, theirs.skel);
      const hit = tok >= COPY_SIM ? { sim: tok, basis: 'token' } : skel >= TYPE2_SIM ? { sim: skel, basis: 'structure' } : null;
      if (hit && (!best || hit.sim > best.sim || (hit.sim === best.sim && o.id < best.dupOf))) best = { id, dupOf: o.id, sim: +hit.sim.toFixed(3), basis: hit.basis };
    }
    if (best) out.push(best);
  }
  return out;
}

/**
 * finding #28: pure, ambient-state-free rename matcher (lifted here VERBATIM by #33). A removed node
 * and an added node that are the same code (rename-in-place = same file, or move-with-name = same
 * label) confirm as one rename at ≥0.85 identifier-normalized body similarity, or — when a body is
 * unreadable — a same-file span-shape (|Δloc|≤1) fallback. Uses the already-built byId indexes (no
 * g.nodes.find), hoists each OLD body's skeleton out of the inner loop, and memoizes each NEW body's
 * skeleton once for the whole pass (null bodies memoized too). Returns renamed[] sorted by `from`.
 */
export function detectRenames({ before, after, bIx, aIx, nodesRemoved, nodesAdded, bReader, aReader }) {
  const skelOf = (reader, n) => { const b = reader.bodyOf(n); return b == null ? null : structuralShingles(capBody(b), 3); };
  const newSkelMemo = new Map(); // newId -> skeleton | null (each new body shingled at most once)
  const skelOfNew = (newN) => { if (!newSkelMemo.has(newN.id)) newSkelMemo.set(newN.id, skelOf(aReader, newN)); return newSkelMemo.get(newN.id); };
  const renamed = [];
  const addedPool = new Set(nodesAdded);
  for (const oldId of nodesRemoved) {
    const oldN = bIx.byId.get(oldId);
    if (!oldN || oldN.kind === 'module') continue;
    const oldSkel = skelOf(bReader, oldN); // hoisted: shingled once per removed node, not once per pair
    let best = null;
    for (const newId of addedPool) {
      const newN = aIx.byId.get(newId);
      if (!newN || newN.kind !== oldN.kind) continue;
      const sameFile = newN.file === oldN.file;
      const sameLabel = newN.label === oldN.label;
      if (!sameFile && !sameLabel) continue; // rename-in-place or move-with-name — not both changed
      const newSkel = skelOfNew(newN);
      const sim = (oldSkel != null && newSkel != null) ? jaccard(oldSkel, newSkel) : null;
      const isMatch = sim != null ? sim >= 0.85 : (sameFile && Math.abs((newN.loc || 0) - (oldN.loc || 0)) <= 1);
      if (isMatch && (!best || (sim || 0) > (best.sim || 0))) best = { from: oldId, to: newId, sim: sim != null ? +sim.toFixed(3) : null };
    }
    if (best) { renamed.push(best); addedPool.delete(best.to); }
  }
  renamed.sort((x, y) => (x.from < y.from ? -1 : 1));
  return renamed;
}

/**
 * OPS-02/03: before file -> after file for files that exist on one side only. A pair matches on
 * identical content hash (meta.sources), else by the most symbol renames between the two files.
 * Each after file is claimed once.
 */
export function fileRenames(before, after, renamed, bIx, aIx) {
  const filesOf = (g) => new Set([...Object.keys(g.meta?.sources || {}), ...g.nodes.map((n) => n.file)]);
  const bFiles = filesOf(before), aFiles = filesOf(after);
  const gone = [...bFiles].filter((f) => !aFiles.has(f)).sort();
  const fresh = new Set([...aFiles].filter((f) => !bFiles.has(f)));
  const map = new Map(), claimed = new Set();
  const claim = (from, to) => { map.set(from, to); claimed.add(to); };
  const hashOf = (g, f) => g.meta?.sources?.[f]?.h ?? null;
  for (const f of gone) {
    const h = hashOf(before, f);
    const same = h == null ? [] : [...fresh].filter((t) => !claimed.has(t) && hashOf(after, t) === h);
    if (same.length === 1) claim(f, same[0]);
  }
  const votes = new Map(); // before file -> Map(after file -> count)
  for (const r of renamed) {
    const from = bIx.byId.get(r.from)?.file, to = aIx.byId.get(r.to)?.file;
    if (!from || !to || map.has(from) || !fresh.has(to) || !gone.includes(from)) continue;
    if (!votes.has(from)) votes.set(from, new Map());
    votes.get(from).set(to, (votes.get(from).get(to) || 0) + 1);
  }
  for (const f of gone) {
    const best = [...(votes.get(f) || [])].filter(([t]) => !claimed.has(t)).sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1))[0];
    if (best) claim(f, best[0]);
  }
  return map;
}

/**
 * Compare two normalized graphs → { payload, code }. `opts.bIx`/`opts.aIx` accept prebuilt indexes
 * (the MCP fast path passes the cached after-index); `opts.names` supplies the {before,after} basename
 * fallbacks used only when a graph has no meta.target. Readers are built inside from each graph's
 * meta.root (rename detection). Regression = a NEW cycle, a NEW confirmed duplication, or an EXISTING
 * symbol that lost all callers; a brand-new uncalled node is reported but is NOT a gate failure.
 */
export function diffGraphs(before, after, { names = {}, bIx, aIx, onIncomplete = 'warn' } = {}) {
  bIx = bIx || buildIndex(before);
  aIx = aIx || buildIndex(after);

  const idsOf = (g) => new Set(g.nodes.map((n) => n.id));
  const bIds = idsOf(before), aIds = idsOf(after);
  const sortedDiff = (a, b) => [...a].filter((x) => !b.has(x)).sort();

  const bEdges = new Set(before.edges.map(edgeKey)), aEdges = new Set(after.edges.map(edgeKey));
  const crossCount = (g, ix) => g.edges.filter((e) => {
    const f = ix.byId.get(e.from), t = ix.byId.get(e.to);
    return f && t && f.domain !== t.domain;
  }).length;

  // Only CONFIRMED findings (high/medium) participate — a low/refuted candidate must never block a gate.
  const CONFIRMED = new Set(['high', 'medium']);
  const confirmed = (g) => g.overlaps.filter((o) => o.confidence == null || CONFIRMED.has(o.confidence));
  const ovOut = (o) => ({
    kind: o.kind, title: o.title || '', nodes: [...(o.nodes || [])].sort(),
    ...(o.evidence ? { evidence: o.evidence } : {}),
    ...(o.confidence ? { confidence: o.confidence } : {}),
    ...(Number.isFinite(o.bodySim) ? { bodySim: o.bodySim } : {}),
  });
  const byTitle = (x, y) => (x.title < y.title ? -1 : x.title > y.title ? 1 : 0);

  const bCyc = fileCycles(before), aCyc = fileCycles(after);

  const bOrph = new Set(orphans(before, bIx).map((o) => o.id));
  const aOrph = new Set(orphans(after, aIx).map((o) => o.id));

  let nodesAdded = sortedDiff(aIds, bIds);
  let nodesRemoved = sortedDiff(bIds, aIds);

  // RENAME DETECTION (finding #28): a removed + an added node that are the same code are ONE rename,
  // withdrawn from added/removed. Above RENAME_CAP nodes on either side it is skipped, surfaced via
  // renameCheck. Regression logic is untouched.
  let renamed = [];
  let renameCheck; // additive: present only when detection was CAPPED (both sides non-empty, one > cap)
  let aReaderMemo, bReaderMemo;
  const aReader = () => (aReaderMemo ||= sourceReader(after.meta && after.meta.root));
  const bReader = () => (bReaderMemo ||= sourceReader(before.meta && before.meta.root));
  if (nodesRemoved.length && nodesAdded.length) {
    if (nodesRemoved.length <= RENAME_CAP && nodesAdded.length <= RENAME_CAP) {
      renamed = detectRenames({ before, after, bIx, aIx, nodesRemoved, nodesAdded, bReader: bReader(), aReader: aReader() });
      if (renamed.length) {
        const renamedFrom = new Set(renamed.map((r) => r.from)), renamedTo = new Set(renamed.map((r) => r.to));
        nodesRemoved = nodesRemoved.filter((id) => !renamedFrom.has(id));
        nodesAdded = nodesAdded.filter((id) => !renamedTo.has(id));
      }
    } else {
      renameCheck = { skipped: true, removed: nodesRemoved.length, added: nodesAdded.length, cap: RENAME_CAP };
    }
  }
  const orphansAdded = sortedDiff(aOrph, bOrph);
  const orphansRemoved = sortedDiff(bOrph, aOrph);
  // OPS-02: renamed files keep their cycles; only an edge that closes or extends a cycle is new.
  const fileMap = fileRenames(before, after, renamed, bIx, aIx);
  // A file moved with identical bytes carries its symbols unchanged, even where a body could not be
  // read for rename detection (or detection was capped): pair them by kind, label and line.
  const movedPairs = [];
  for (const [from, to] of fileMap) {
    const h = before.meta?.sources?.[from]?.h;
    if (h == null || h !== after.meta?.sources?.[to]?.h) continue;
    const slot = (n) => `${n.kind}\x00${n.label}\x00${n.line}`;
    const fresh = new Map(nodesAdded.map((id) => aIx.byId.get(id)).filter((n) => n?.file === to).map((n) => [slot(n), n.id]));
    for (const id of nodesRemoved) {
      const n = bIx.byId.get(id);
      const match = n?.file === from && fresh.get(slot(n));
      if (match) { movedPairs.push({ from: id, to: match, sim: null }); fresh.delete(slot(n)); }
    }
  }
  if (movedPairs.length) {
    const from = new Set(movedPairs.map((r) => r.from)), to = new Set(movedPairs.map((r) => r.to));
    nodesRemoved = nodesRemoved.filter((id) => !from.has(id));
    nodesAdded = nodesAdded.filter((id) => !to.has(id));
    renamed = [...renamed, ...movedPairs].sort((x, y) => (x.from < y.from ? -1 : 1));
  }
  const { added: cyclesAdded, removed: cyclesRemoved } = cycleDelta(bCyc, aCyc, fileMap);
  // A refresh drops findings. Empty arrays on that side are missing analysis,
  // not evidence that duplication was removed or that the check passed.
  const duplicationEvaluated = !before.meta?.overlapsDroppedAt && !after.meta?.overlapsDroppedAt;
  // OPS-03: a finding survives a move. Before-side node ids map through the renames, and a finding
  // whose kind and member bodies are unchanged matches whatever its ids are now.
  const renameTo = new Map(renamed.map((r) => [r.from, r.to]));
  const bodyKey = (reader, ix, id) => {
    const n = ix.byId.get(id), body = n && reader().bodyOf(n);
    return body == null ? `id:${id}` : sha1(tokenize(body).join(' '));
  };
  const ovKeys = (o, side) => {
    const ids = [...(o.nodes || [])];
    const mapped = side === 'before' ? ids.map((id) => renameTo.get(id) || id) : ids;
    const [reader, ix] = side === 'before' ? [bReader, bIx] : [aReader, aIx];
    return [`id\x00${o.kind}\x00${mapped.sort().join(',')}`, `body\x00${o.kind}\x00${ids.map((id) => bodyKey(reader, ix, id)).sort().join(',')}`];
  };
  const ovDelta = (from, fromSide, to, toSide) => {
    const known = new Set(to.flatMap((o) => ovKeys(o, toSide)));
    return from.filter((o) => !ovKeys(o, fromSide).some((k) => known.has(k))).map(ovOut).sort(byTitle);
  };
  const bOv = duplicationEvaluated ? confirmed(before) : [], aOv = duplicationEvaluated ? confirmed(after) : [];
  const overlapsAdded = duplicationEvaluated ? ovDelta(aOv, 'after', bOv, 'before') : [];
  const overlapsRemoved = duplicationEvaluated ? ovDelta(bOv, 'before', aOv, 'after') : [];
  // OPS-03: a copy under a new name shares no label, so overlap's same-name pass cannot see it.
  // Body-compare each added function against every mapped body, bounded by the change size.
  let copyCheck; // additive: present only when the pass was skipped for size
  if (duplicationEvaluated && nodesAdded.length) {
    if (nodesAdded.length > RENAME_CAP) copyCheck = { skipped: true, added: nodesAdded.length, cap: RENAME_CAP };
    else if (aReader().available) {
      const pairKey = (ids) => [...ids].sort().join('\x00');
      const seen = new Set();
      const covered = (x, y) => seen.has(pairKey([x, y])) || aOv.some((o) => (o.nodes || []).includes(x) && o.nodes.includes(y));
      // An added node is old code under a new id when its exact body was removed in this change, or
      // when its file (through renames) already held that body under the same label: ids of
      // same-name declarations carry their line, so a shift can hand one id to a sibling.
      let removedBodies, sameName;
      const wasThere = (id) => {
        if (!removedBodies) {
          removedBodies = new Set(nodesRemoved.map((r) => bodyKey(bReader, bIx, r)));
          // after-side file + label -> ids on each side. Labels are bare names, so a file can hold
          // several same-label nodes; compare counts, or a pasted second copy reads as old code.
          sameName = { before: new Map(), after: new Map() };
          const add = (m, k, x) => { if (!m.has(k)) m.set(k, []); m.get(k).push(x); };
          for (const b of before.nodes) add(sameName.before, `${fileMap.get(b.file) || b.file}\x00${b.label}`, b.id);
          for (const a of after.nodes) add(sameName.after, `${a.file}\x00${a.label}`, a.id);
        }
        const n = aIx.byId.get(id), key = bodyKey(aReader, aIx, id), k = `${n.file}\x00${n.label}`;
        if (removedBodies.has(key)) return true;
        const count = (ids, reader, ix) => (ids || []).filter((x) => bodyKey(reader, ix, x) === key).length;
        const had = count(sameName.before.get(k), bReader, bIx);
        return had > 0 && count(sameName.after.get(k), aReader, aIx) <= had;
      };
      for (const { id, dupOf, sim, basis } of findCopies(after, aIx, nodesAdded, aReader())) {
        if (covered(id, dupOf) || wasThere(id)) continue;
        seen.add(pairKey([id, dupOf]));
        const n = aIx.byId.get(id), o = aIx.byId.get(dupOf);
        overlapsAdded.push(ovOut({
          kind: 'duplicate-logic', confidence: 'high', bodySim: sim, nodes: [id, dupOf],
          title: `\`${n.label}\` (new) duplicates \`${o.label}\``,
          evidence: `${id} is added in this change; its body is ${Math.round(sim * 100)}% similar to ${dupOf} (${basis === 'token' ? 'token shingles' : 'structure with identifiers renamed'}).`,
        }));
      }
      overlapsAdded.sort(byTitle);
    }
  }
  // regressed orphans = newly-orphaned nodes that EXISTED before (lost their callers), not brand-new
  const regressedOrphans = orphansAdded.filter((id) => bIds.has(id));

  const regressions = [];
  if (cyclesAdded.length) regressions.push(`${cyclesAdded.length} new dependency cycle(s)`);
  if (overlapsAdded.length) regressions.push(`${overlapsAdded.length} new duplication finding(s)`);
  if (regressedOrphans.length) regressions.push(`${regressedOrphans.length} symbol(s) lost all callers`);

  // AC-41: only diagnostics new in `after`, or in the changed files and the changed symbols' mapped
  // callers/callees, make the delta inconclusive; the rest are reported as pre-existing limits.
  const { blocking: incomplete, preExisting } = scopedCompleteness(before, after, { ...changeScope(before, after, { renamed, fileMap }), onIncomplete, roleOf, fileMap });
  const cdBefore = crossCount(before, bIx), cdAfter = crossCount(after, aIx);
  const payload = {
    before: before.meta.target || names.before,
    after: after.meta.target || names.after,
    nodes: { added: nodesAdded, removed: nodesRemoved, renamed, ...(renameCheck ? { renameCheck } : {}) },
    edges: { added: [...aEdges].filter((k) => !bEdges.has(k)).length, removed: [...bEdges].filter((k) => !aEdges.has(k)).length },
    domains: { before: new Set(before.nodes.map((n) => n.domain)).size, after: new Set(after.nodes.map((n) => n.domain)).size },
    crossDomainEdges: { before: cdBefore, after: cdAfter, delta: cdAfter - cdBefore },
    overlaps: { added: overlapsAdded, removed: overlapsRemoved, ...(copyCheck ? { copyCheck } : {}) },
    cycles: { added: cyclesAdded, removed: cyclesRemoved },
    orphans: { added: orphansAdded, removed: orphansRemoved },
    regressions,
    ok: !incomplete && regressions.length === 0,
    ...(incomplete ? { status: 'inconclusive' } : {}),
    // API §5: the shared verdict object — same fields, same check label, on every presenter.
    verdict: gateVerdict(before, after, { exemptExported: true, newDuplications: overlapsAdded, scope: 'full', completeness: incomplete, fileMap }),
    analysis: {
      scope: 'mapped-graph-delta',
      ...(incomplete ? { completeness: incomplete } : {}),
      ...(preExisting ? { preExistingLimits: preExisting } : {}),
      checks: { cycles: incomplete ? 'incomplete' : 'evaluated', lostCallers: incomplete ? 'incomplete' : 'evaluated', duplication: duplicationEvaluated ? 'evaluated' : 'not-evaluated', behavior: 'not-evaluated' },
      nextSteps: [
        ...(incomplete ? [INCOMPLETE_STEP] : []),
        ...(preExisting?.diagnosticCount ? [PRE_EXISTING_STEP] : []),
        ...(!duplicationEvaluated ? ['Duplication was not evaluated: refresh dropped findings. Rebuild both snapshots with the full pipeline, or review changed symbols with codeweb_review gate:true.'] : []),
        'Mapped structural checks do not establish behavioral correctness; run the relevant tests.',
      ],
    },
  };
  return { payload, code: incomplete ? 2 : payload.ok ? 0 : 1 };
}
