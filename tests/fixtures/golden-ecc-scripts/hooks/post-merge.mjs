// hooks/post-merge.mjs: defines its own log helper.
function log(line) {
  process.stderr.write('[postMerge] ' + line + '\n');
}

export function postMergeMain(args) {
  log('start');
  const out = args.map((a) => a.trim());
  log('done ' + out.length);
  return out;
}
