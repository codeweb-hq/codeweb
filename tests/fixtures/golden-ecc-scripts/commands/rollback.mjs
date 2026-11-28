// commands/rollback.mjs: calls the ambient log() without importing any of the definitions.
export function rollbackStep1(ctx) {
  log('rollback step 1');
  return ctx;
}

export function rollbackStep2(ctx) {
  log('rollback step 2');
  return ctx;
}

export function rollbackStep3(ctx) {
  log('rollback step 3');
  return ctx;
}

export function rollbackStep4(ctx) {
  log('rollback step 4');
  return ctx;
}

