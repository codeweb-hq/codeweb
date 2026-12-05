// reporting/report.mjs: defines its own log helper.
function log(line) {
  process.stderr.write('[report] ' + line + '\n');
}

export function reportMain(args) {
  log('start');
  const out = args.map((a) => a.trim());
  log('done ' + out.length);
  return out;
}
