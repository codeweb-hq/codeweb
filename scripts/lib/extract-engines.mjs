// Extractor engines (ENG-26): the two optional accelerators runExtract can lean on — universal-ctags
// for symbol discovery and the tree-sitter tiers for methods, dispatch edges and exact complexity.
// Moved verbatim from runExtract. Both degrade to the regex scanner, per file, on any failure.

import { loadTsEngine, loadLangEngine, probeAst, grammarRefused } from './ts-engine.mjs'; // optional tree-sitter tiers (JS/TS + Java/C# dispatch)
import { execCtags } from './external-tools.mjs'; // SEC-23: ctags never reads the target's .ctags.d

// Apple/BSD ctags rejects our flags; any failure means "no accelerator", never an error.
const tryCtags = (args) => { try { return execCtags(args, { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['pipe', 'pipe', 'pipe'] }); } catch { return null; } };
export const ctagsAvailable = () => tryCtags(['--version']) != null;

// ctags accelerator: returns array of {name,line,kind} or null
const parseCtagsLines = (out, bucketByPath) => {
  const syms = bucketByPath ? null : [];
  for (const ln of out.split(/\r?\n/)) {
    if (!ln.trim()) continue;
    try {
      const j = JSON.parse(ln);
      if (j._type !== 'tag' || !j.name) continue;
      const s = { name: j.name, line: j.line || 1, kind: j.kind || 'symbol', exports: false };
      if (bucketByPath) { const arr = bucketByPath.get(j.path) || []; arr.push(s); bucketByPath.set(j.path, arr); }
      else syms.push(s);
    } catch { /* skip */ }
  }
  return syms;
};

/**
 * finding 12: on a COLD run, ONE ctags process serves every file (`-L -`, list on stdin) instead
 * of one execFileSync per file — the spawn floor alone measured ≥0.9s per 600 files with a no-op
 * shim, ~10x more with real ctags option parsing; minutes of pure process churn at repo scale.
 * Warm runs keep the per-file spawn: misses are few there, and one small spawn beats re-tagging
 * the whole repo. A batch failure degrades to the per-file path, which degrades to the regex
 * scanner — the same graceful ladder as before, per file.
 * `isCold()` is read at call time: the scan cache is loaded after this factory runs.
 */
export function createCtags(files, isCold) {
  let ctagsBatch; // undefined = not run, null = failed, Map(path -> syms)
  function ctagsBatchOnce() {
    if (ctagsBatch !== undefined) return ctagsBatch;
    try {
      const out = execCtags(['--output-format=json', '--fields=+n-P', '-f', '-', '-L', '-'],
        { encoding: 'utf8', maxBuffer: 1 << 28, input: files.join('\n'), stdio: ['pipe', 'pipe', 'pipe'] });
      ctagsBatch = new Map();
      parseCtagsLines(out, ctagsBatch);
    } catch { ctagsBatch = null; }
    return ctagsBatch;
  }
  return function ctagsSymbols(file) {
    if (isCold()) { // cold: the whole-run batch
      const batch = ctagsBatchOnce();
      if (batch != null) { const syms = batch.get(file) || []; return syms.length ? syms : null; }
    }
    const out = tryCtags(['--output-format=json', '--fields=+n-P', '-f', '-', file]);
    if (out == null) return null;
    const syms = parseCtagsLines(out, null);
    return syms.length ? syms : null;
  };
}

// WASM parser engines are stateless and expensive to init — memoized PROCESS-WIDE (not per
// runExtract call), so the in-process hook (#18b) and #6's concurrent IE trials pay the ~1.4s init
// at most once. Memoize the load PROMISE, not the resolved value, so two concurrent first-calls
// single-flight it; a null resolution = load-failed, kept (per-process "once failed, stays null",
// mirroring the old module-global memo).
let _tsEnginePromise;               // undefined = not attempted; Promise<engine|null>
const _langEnginePromises = {};     // langKey -> Promise<engine|null>

/**
 * Tree-sitter tier — DEFAULT-ON since v9 (it was opt-in): dynamic-dispatch call edges (this.m(),
 * typed-receiver x.m()) are the regex tier's one recall gap, measured directly in the oracle A/B
 * (6/30 under-recalled symbols, all dispatch/re-export). web-tree-sitter is an optionalDependency —
 * when it or the vendored grammar is unavailable, loadTsEngine() returns null and every file falls
 * back to the regex scanner (CI without npm install keeps working; meta.engine records which tier
 * ran, and the scan cache is namespaced per engine, so reproducibility holds per install state).
 * `--engine regex` / CODEWEB_ENGINE=regex force the old behavior.
 * Spec A (docs/specs/perf-lazy-ast.md): PROBE availability up front (file existence + module
 * resolution — cheap), LOAD the WASM engines lazily at the first file that actually needs a
 * parse. A warm cached run — or any run whose AST products all come from the cache — never pays
 * the ~1.4s runtime+grammar init. Everything decided at startup (cache namespace, meta stamp,
 * banner engine name) derives from the probe, so fragments stay byte-identical either way.
 * The returned object carries the per-run state the banner and cache write read
 * (`loadFailed`, `loadedThisRun`).
 */
export function createAstTier(engine) {
  let probe = { ts: false, java: false, csharp: false, tsVersion: null };
  if (engine !== 'regex') {
    probe = probeAst();
    if (!probe.ts && (engine === 'tree-sitter' || engine === 'ts')) {
      console.error('[extract] --engine tree-sitter requested but web-tree-sitter/grammar unavailable; falling back to regex F4');
    }
  }
  const tier = {
    probe,
    // Poison guard: if a probe said "available" but the real load later fails, complexity/dispatch
    // fell back to regex mid-run — a `+ts`-namespaced cache must never memoize that state.
    loadFailed: false,
    loadedThisRun: false,    // per-run: an engine actually initialized this run (banner: loaded vs idle)
    tsEngineGet,
    langEngineFor,
  };
  const failLogged = new Set();          // per-run: engine keys whose load-failure was already logged
  async function tsEngineGet() {
    if (!probe.ts) return null;
    if (_tsEnginePromise === undefined) _tsEnginePromise = loadTsEngine().then((e) => e || null, () => null); // single-flight, process-wide
    const eng = await _tsEnginePromise;
    if (eng) tier.loadedThisRun = true;
    else { tier.loadFailed = true; if (!failLogged.has('ts') && !grammarRefused('typescript')) { failLogged.add('ts'); console.error('[extract] AST probe passed but the ts engine failed to load — scan cache disabled for this run'); } } // a refused grammar already printed its one line (T5.5)
    return eng;
  }
  // Java/C# dispatch tier (docs/specs/java-cs-tree-sitter.md): regex keeps owning their NODES;
  // the AST contributes the dispatch edges regex precision-gates away. Loaded lazily on the first
  // file of each language; unavailable -> byte-identical regex output (the standing contract).
  async function langEngineFor(langKey) {
    if (engine === 'regex' || !probe[langKey]) return null;
    if (_langEnginePromises[langKey] === undefined) _langEnginePromises[langKey] = loadLangEngine(langKey).then((e) => e || null, () => null); // single-flight, process-wide
    const eng = await _langEnginePromises[langKey];
    if (eng) tier.loadedThisRun = true;
    else { tier.loadFailed = true; if (!failLogged.has(langKey) && !grammarRefused(langKey)) { failLogged.add(langKey); console.error(`[extract] AST probe passed but the ${langKey} engine failed to load — scan cache disabled for this run`); } }
    return eng;
  }
  return tier;
}
