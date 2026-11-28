// installer/install.mjs: defines its own log helper.
function log(line) {
  process.stderr.write('[install] ' + line + '\n');
}

export function installMain(args) {
  log('start');
  const out = args.map((a) => a.trim());
  log('done ' + out.length);
  return out;
}
