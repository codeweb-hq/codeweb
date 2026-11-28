// tasks/clean.mjs: imports the shared log.
import { log, readConfig } from '../lib/utils.mjs';

export function cleanRun(opts) {
  log('clean run');
  return readConfig(opts);
}

export function cleanReport(result) {
  log('clean report ' + result);
}
