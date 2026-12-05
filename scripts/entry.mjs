// Package command dispatch. Explicit paths keep directories named after commands addressable.
// CLI-06/07: every documented tool is a subcommand (lib/commands.mjs), `--version`/`-v`/`version`
// print the package version, and `help`/`--help` print the command table.
import { resolve } from 'node:path';
import { readFileSync, statSync } from 'node:fs';
import { die, editDistance, setSubcommand } from './lib/cli.mjs';
import { SUBCOMMANDS, commandNamed } from './lib/commands.mjs';

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

function helpText() {
  const width = Math.max(...SUBCOMMANDS.map((c) => c.name.length)) + 2;
  return [
    `codeweb ${VERSION}`,
    '',
    'usage: codeweb [<SRC>] [flags]      map a directory (default: the current one) into <SRC>/.codeweb',
    '       codeweb <command> [args]     run one command against the map',
    '       codeweb help <command>       show one command\'s usage',
    '',
    'commands:',
    ...SUBCOMMANDS.map((c) => `  ${c.name.padEnd(width)}${c.summary}`),
    '',
    'examples:',
    '  codeweb .                                  map the current directory',
    '  codeweb setup --client cursor              print the MCP setup for Cursor',
    '  codeweb doctor                             check the install and the map',
    '  codeweb explain parseArgs                  callers and callees of one symbol',
    '  codeweb review .codeweb/graph.json --changed src/a.js',
    '  codeweb gate --base origin/main            check this branch against main',
    '',
    'Commands use the nearest .codeweb/ above the current directory unless you pass a graph path.',
    'Map flags: codeweb . --help    Version: codeweb --version',
    'To map a directory named like a command, give a path: codeweb ./<name>  or  codeweb -- <name>',
  ].join('\n');
}

function unknownCommand(name) {
  const near = SUBCOMMANDS.map((c) => [c.name, editDistance(name, c.name)]).sort((a, b) => a[1] - b[1])[0];
  die(`unknown command: ${name}${near && near[1] <= 2 ? ` (did you mean ${near[0]}?)` : ''}\nrun codeweb help for the list`, 2);
}

async function runCommand(command) {
  setSubcommand(command.name);
  if (command.name === 'mcp') process.env.CODEWEB_BIN = '1'; // the server's main guard (see bin/codeweb-mcp.mjs)
  const module = await import(`./${command.script}`);
  if (command.name === 'doctor') module.runDoctorCommand();
}

const isDir = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };

const first = process.argv[2];
if (first === '--') {
  process.argv.splice(2, 1);
  if (process.argv[2]) process.argv[2] = resolve(process.argv[2]);
  await import('./run.mjs');
} else if (first === '--version' || first === '-v' || first === 'version') {
  console.log(VERSION);
} else if (first === 'help' || first === '--help' || first === '-h') {
  const topic = process.argv[3];
  if (topic === undefined) console.log(helpText());
  else {
    const command = commandNamed(topic);
    if (!command) unknownCommand(topic);
    process.argv.splice(2, 2, '--help');
    await runCommand(command);
  }
} else if (commandNamed(first)) {
  if (isDir(first)) console.error(`[codeweb] "${first}" is a codeweb command; to map the directory, run: codeweb ./${first}`);
  process.argv.splice(2, 1);
  await runCommand(commandNamed(first));
} else {
  await import('./run.mjs');
}
