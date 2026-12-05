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
`<target>/.codeweb/`. Outside the target it writes only its key and stamps under `~/.codeweb/`.
codeweb does not modify source files. `codemod --write` is a separate,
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

## Running on a repository you did not write

A repository can commit its own `.codeweb/` directory. Everything in it is text the repository
author chose, so the hooks and the MCP server use a map only when your machine built it.

When codeweb writes `graph.json` or its scan cache, it records an HMAC-SHA256 of the file in
`.codeweb/.origin`. The key is a random secret in `~/.codeweb/key`, created on first use and
readable only by you. The workspace `.gitignore` keeps `.origin` out of git.

If `.origin` is missing or does not match, the hooks print one line asking you to run `codeweb_map`
and show nothing from the map. The MCP tools return the same request as an error. A `.codeweb/` you
copy from another machine also gets this notice; run `codeweb_map` once to rebuild it there.

If codeweb cannot write its key, for example because your home directory is read-only, a map
prints one warning. The hooks and the MCP server then name the key problem instead of asking for
a rebuild.

The hooks and the MCP server look for `.codeweb/` from the working directory up to the repository
root, the nearest folder that holds `.git`. Outside a repository they climb only through folders
you own, and they never use `~/.codeweb` from a folder below your home directory.

In hook output, codeweb escapes control characters in file names, symbol names and summaries. It
quotes unusual names and cuts each value at 120 characters, so a name cannot add a line that looks
like codeweb's own. The session brief states that these values are repository data.

The CLI scripts still read any graph you name on the command line.

## Supply chain

CI publishes releases with **npm provenance attestation** (SLSA). Run `npm audit signatures` to
verify an installation. The repository pins each vendored tree-sitter grammar and records its
provenance in `scripts/grammars/PROVENANCE.md`.

## Report a security issue

Open a GitHub issue for a non-sensitive report. For sensitive information, use the maintainer
email address in `package.json`. The project does not have a bounty program. The maintainer gives
security reports priority.
