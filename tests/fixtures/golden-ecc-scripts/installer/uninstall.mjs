// installer/uninstall.mjs: defines its own log helper.
function log(line) {
  process.stderr.write('[uninstall] ' + line + '\n');
}

export function uninstallMain(args) {
  log('start');
  const out = args.map((a) => a.trim());
  log('done ' + out.length);
  return out;
}
