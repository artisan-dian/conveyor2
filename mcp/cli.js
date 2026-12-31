#!/usr/bin/env node
'use strict';
/*
 * conveyor2-mcp            run the MCP server (stdio) — this is what Claude starts
 * conveyor2-mcp setup      register it with Claude Code and/or Claude Desktop
 * conveyor2-mcp doctor     check this machine and the current project
 * conveyor2-mcp init <folder>   set up a project; prints one line of JSON (the pane's Add project)
 */
const cmd = process.argv[2];
if (cmd === 'setup') {
  process.stdout.write(require('./setup').setup(process.argv.slice(3)) + '\n');
} else if (cmd === 'doctor') {
  const { doctor, format } = require('./doctor');
  const { resolveRepo } = require('./server');
  let repo = null;
  try { repo = resolveRepo(process.argv[3]); } catch (e) { if (process.argv[3]) { console.error(e.message); process.exit(1); } }
  const res = doctor({ repo });
  process.stdout.write(format(res) + '\n');
  process.exit(res.ready ? 0 : 1);
} else if (cmd === 'init') {
  process.stdout.write(JSON.stringify(require('./add-project').addProject(process.argv[3])) + '\n');
} else if (cmd === '--version' || cmd === '-v') {
  process.stdout.write(require('../package.json').version + '\n');
} else if (cmd === undefined || cmd === 'serve') {
  require('./server').serve();
} else {
  console.error(`unknown command "${cmd}". Use: setup | doctor | init <folder> | (no argument to run the MCP server)`);
  process.exit(1);
}
