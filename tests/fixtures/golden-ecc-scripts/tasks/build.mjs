// tasks/build.mjs: imports the shared log.
import { log, readConfig } from '../lib/utils.mjs';

export function buildRun(opts) {
  log('build run');
  return readConfig(opts);
}

export function buildReport(result) {
  log('build report ' + result);
}
