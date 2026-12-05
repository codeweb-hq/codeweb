// tasks/release.mjs: imports the shared log.
import { log, readConfig } from '../lib/utils.mjs';

export function releaseRun(opts) {
  log('release run');
  return readConfig(opts);
}

export function releaseReport(result) {
  log('release report ' + result);
}
