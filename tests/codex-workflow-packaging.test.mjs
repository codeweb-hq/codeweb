import './helpers.mjs'; // T1.6 R7: the suite's shared temp HOME (never the real ~/.codeweb)
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {TOOL_SPECS,QUERY_TOOL_SPECS} from '../scripts/lib/tool-specs.mjs';

test('ac_40 packaged coding skill resolves live MCP operations and ships with the analysis runtime',()=>{
  const skill=readFileSync(new URL('../skills/codeweb/SKILL.md',import.meta.url),'utf8');
  const declared=new Set([...TOOL_SPECS,...QUERY_TOOL_SPECS].map(t=>t.name));
  for(const tool of new Set(skill.match(/codeweb_[a-z_]+/g))) assert.ok(declared.has(tool),`undocumented tool ${tool}`);
  const pkg=JSON.parse(readFileSync(new URL('../package.json',import.meta.url)));
  assert.ok(skill.includes(`  version: ${pkg.version}`),'skill metadata must match the packaged runtime');
  const cmd=process.platform==='win32'?'npm.cmd':'npm';
  const packed=spawnSync(cmd,['pack','--dry-run','--json'],{cwd:fileURLToPath(new URL('..',import.meta.url)),encoding:'utf8',shell:process.platform==='win32',maxBuffer:4<<20});
  assert.equal(packed.status,0,packed.stderr);
  const files=new Set(JSON.parse(packed.stdout)[0].files.map(f=>f.path));
  // PLG-09: Codex reads the portable Agent Plugins layout (root plugin.json + mcp.json + skills/);
  // .codex-plugin/plugin.json is its legacy fallback and the cwd-relative .mcp.json is gone.
  for(const path of ['skills/codeweb/SKILL.md','skills/codebase-anatomy/SKILL.md','scripts/mcp-server.mjs','scripts/lib/lexical-bindings.mjs','bin/codeweb-mcp.mjs','plugin.json','mcp.json'])assert.ok(files.has(path),path);
  for(const path of ['.codex-plugin/plugin.json','.mcp.json'])assert.ok(!files.has(path),`${path} no longer ships`);
  const manifest=JSON.parse(readFileSync(new URL('../plugin.json',import.meta.url)));
  assert.equal(manifest.$schema,'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json');
  assert.equal(manifest.name,'codeweb');assert.equal(manifest.version,pkg.version);
  const mcp=JSON.parse(readFileSync(new URL('../mcp.json',import.meta.url)));
  assert.equal(mcp.$schema,'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json');
  assert.deepEqual(Object.keys(mcp.mcpServers),['codeweb']);
  const server=mcp.mcpServers.codeweb;
  assert.deepEqual([server.type,server.command,...server.args],['stdio','node','${PLUGIN_ROOT}/bin/codeweb-mcp.mjs']); // PLG-01: the Node-version guard shim, not the bare server
  assert.equal(server.cwd,undefined,'no cwd: the server finds the project from MCP roots, never from where it starts');
});
