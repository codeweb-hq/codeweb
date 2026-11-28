// Open a file in the user's default app (`--open`). The path comes from the target directory, so
// it must never pass through anything that re-parses it (SEC-05: `$(...)` in a directory name ran
// under a shell). macOS and Linux get it as one argv entry. Windows has no opener that takes one
// argv entry safely: cmd re-parses `&`, and explorer.exe splits unquoted commas
// (`pkg,payload.exe,`). PowerShell's Invoke-Item reads it from an environment variable, so the
// path never appears in a command line at all. (Start-Process has no -LiteralPath parameter.)

import { execFileSync } from 'node:child_process';

/** The opener for `platform` as { cmd, args, env }. Pure: tests pin each platform's shape. */
export function openerCommand(platform, path, env) {
  if (platform === 'win32') {
    return {
      cmd: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-Command', 'Invoke-Item -LiteralPath $env:CODEWEB_OPEN'],
      env: { ...env, CODEWEB_OPEN: path },
    };
  }
  return { cmd: platform === 'darwin' ? 'open' : 'xdg-open', args: [path], env };
}

/** What a user types to open a file by hand, for printed hints. */
export const openHint = (platform = process.platform) =>
  platform === 'win32' ? 'Invoke-Item -LiteralPath' : platform === 'darwin' ? 'open' : 'xdg-open';

/** Open `path` in the default app. Best-effort: a missing opener or a failure is ignored. */
export function openFile(path) {
  const { cmd, args, env } = openerCommand(process.platform, path, process.env);
  try {
    execFileSync(cmd, args, { stdio: 'ignore', env });
  } catch {
    /* opening is best-effort */
  }
}
