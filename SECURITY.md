# Security

codeweb is a local, read-only code-analysis tool.

## Data access

codeweb reads source files under the selected target and files in `<target>/.codeweb/`. codeweb
also reads `codeweb.rules.json` and an lcov file when you supply them.

One known gap: when `rg` is not installed, mapping follows a symlinked file inside the target even
if it points outside the target. Symlinked directories are not followed. A fix is tracked.

codeweb treats `graph.json` as data. When codeweb reads a file that a graph at
`<dir>/.codeweb/graph.json` names, the path cannot reach outside `<dir>`, and codeweb does not
follow a symlink to reach it. A graph that records a root outside `<dir>` is refused.

The MCP server accepts path arguments only inside the roots the client declared, or else inside its
working directory. It never allows `/` or your home directory implicitly. Set `CODEWEB_ALLOW_PATHS`
to a list of absolute paths to allow more directories.

codeweb writes `graph.json`, `report.html`, findings Markdown, caches, and sidecars under
`<target>/.codeweb/`. codeweb does not modify source files. `codemod --write` is a separate,
explicit CLI option and is not available through MCP.

codeweb does not write through a symbolic link in its `.codeweb` workspace. A map refuses a
`.codeweb` that is a symlink, or one that contains a symlink, unless you choose the directory with
`--out-dir`. Hooks and the MCP server write nothing into a symlinked `.codeweb`.

The CI gate does not append its `--history` file through a symlink or a hard link. `--serve`
refuses a request whose real path is outside the served directory.

`--serve` also refuses (403) a request whose `Host` header is not `127.0.0.1`, `localhost` or
`[::1]` with the bound port, so a web page cannot read the report by pointing its own hostname
at 127.0.0.1 (DNS rebinding). It serves only `report.html` and `report.md`; the graph, scan cache,
history and stats files get 404.

codeweb does not:

- execute target code
- make network requests
- send telemetry
- require dependencies

The local activity ledger remains in `.codeweb/stats.json` and is never transmitted. Set
`CODEWEB_NO_STATS=1` to disable the ledger. codeweb runs with an empty `node_modules` directory.
The optional wasm grammar improves extraction.

## Supply chain

CI publishes releases with **npm provenance attestation** (SLSA). Run `npm audit signatures` to
verify an installation. The repository pins each vendored tree-sitter grammar and records its
provenance in `scripts/grammars/PROVENANCE.md`.

## Report a security issue

Open a GitHub issue for a non-sensitive report. For sensitive information, use the maintainer
email address in `package.json`. The project does not have a bounty program. The maintainer gives
security reports priority.
