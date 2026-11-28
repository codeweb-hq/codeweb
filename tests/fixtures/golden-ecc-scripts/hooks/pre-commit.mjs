// hooks/pre-commit.mjs: defines its own log helper.
function log(line) {
  process.stderr.write('[preCommit] ' + line + '\n');
}

export function preCommitMain(args) {
  log('start');
  const out = args.map((a) => a.trim());
  log('done ' + out.length);
  return out;
}
