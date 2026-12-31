#!/usr/bin/env node
'use strict';
/* conveyor2-mcp setup: what it passes to claude, and which Desktop config it writes.
 * claude is a stand-in that records its arguments; every folder is a temp folder. */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const WIN = process.platform === 'win32';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor-setup-'));
const dir = (...p) => { const d = path.join(tmp, ...p); fs.mkdirSync(d, { recursive: true }); return d; };
const bin = dir('fake bin'), home = dir('home');
const calls = path.join(tmp, 'calls.jsonl');
const APPDATA = dir('Roaming'), LOCALAPPDATA = dir('Local');
Object.assign(process.env, { HOME: home, USERPROFILE: home, APPDATA, LOCALAPPDATA, FAKE_CALLS: calls, CONVEYOR2_HOME: dir('store') });
process.env.PATH = bin + path.delimiter + process.env.PATH;
process.env.SHELL = path.join(tmp, 'no-shell'); // macOS/Linux: a login shell could put the real claude first

const rec = path.join(bin, 'record.js');
fs.writeFileSync(rec, "require('fs').appendFileSync(process.env.FAKE_CALLS, JSON.stringify(process.argv.slice(2)) + '\\n');\n");
const fake = path.join(bin, WIN ? 'claude.cmd' : 'claude');
fs.writeFileSync(fake, WIN ? `@"${process.execPath}" "%~dp0record.js" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${rec}" "$@"\n`, { mode: 0o755 });

let failed = 0;
const check = (ok, name, extra) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || !extra ? '' : `  ${extra}`}`); if (!ok) failed++; };
const recorded = () => { let t = ''; try { t = fs.readFileSync(calls, 'utf8'); } catch { } fs.rmSync(calls, { force: true }); return t.split('\n').filter(Boolean).map(l => JSON.parse(l)); };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Never go on to the real claude: it would change this machine's own registration.
if (require('../../engine/lib/common').which('claude') !== fake) {
  console.log('FAIL the stand-in claude is not the one setup would run');
  process.exit(1);
}

const pkg = path.resolve(__dirname, '..', '..');
const cli = path.join(pkg, 'mcp', 'cli.js');

console.log('\nsetup: arguments reach claude whole');
{
  const { setup } = require('../setup');
  const shop = dir('my shop');
  const out = setup(['--code', '--default-repo', shop]);
  const got = recorded();
  check(same(got[0], ['mcp', 'remove', '-s', 'user', 'conveyor']), 'the old entry is removed first', JSON.stringify(got));
  check(same(got[1], ['mcp', 'add', '-s', 'user', '-e', `CONVEYOR_DEFAULT_REPO=${shop}`, 'conveyor', '--', process.execPath, cli]), 'node, the server and the default repo keep their spaces', JSON.stringify(got[1]));
  check(same(got[2], ['plugin', 'uninstall', 'conveyor-panel', '-s', 'user']), 'the old panel is uninstalled', JSON.stringify(got[2]));
  check(same(got[3], ['plugin', 'install', 'conveyor-panel', '--marketplace', pkg, '-s', 'user']), 'the panel is installed from this package', JSON.stringify(got[3]));
  check(/Claude Code: added/.test(out) && /Conveyor panel: installed/.test(out), 'setup reports both', out);
  const dry = setup(['--code', '--default-repo', shop, '--dry-run']);
  check(dry.includes(`"CONVEYOR_DEFAULT_REPO=${shop}"`) && recorded().length === 0, 'a dry run shows the quotes and runs nothing', dry);
}
{
  // The package and node themselves in folders with a space.
  const copy = dir('npm global', 'conveyor');
  for (const d of ['mcp', 'engine']) fs.cpSync(path.join(pkg, d), path.join(copy, d), { recursive: true });
  const code = "Object.defineProperty(process, 'execPath', { value: process.argv[2] }); require(process.argv[1]).setup(['--code'])";
  const node = path.join(tmp, 'Program Files', 'node.exe');
  spawnSync(process.execPath, ['-e', code, path.join(copy, 'mcp', 'setup.js'), node], { encoding: 'utf8' });
  const got = recorded().map(a => a.map(x => x.replace(fs.realpathSync(tmp), tmp)));
  check(got[1] && same(got[1].slice(-3), ['--', node, path.join(copy, 'mcp', 'cli.js')]), 'node and the package can be in folders with a space', JSON.stringify(got[1]));
  check(got[3] && got[3][4] === copy, 'so can the panel marketplace', JSON.stringify(got[3]));
}

console.log('\nsetup: the Desktop config on Windows');
{
  const { windowsDesktopDir } = require('../setup');
  let n = 0;
  const world = () => { const r = `w${++n}`; return { appData: dir(r, 'Roaming'), localAppData: dir(r, 'Local'), r }; };
  const used = (d, when) => { const f = path.join(d, 'Preferences'); fs.writeFileSync(f, '{}'); fs.utimesSync(f, when, when); };
  const pick = w => windowsDesktopDir ? windowsDesktopDir(w) : { dir: 'no windowsDesktopDir', others: [] };

  let w = world(), classic = path.join(w.appData, 'Claude');
  check(pick(w).dir === classic, 'nothing there: the usual folder');
  used(dir(w.r, 'Roaming', 'Claude'), 100);
  check(pick(w).dir === classic, 'an ordinary install: the usual folder');

  w = world(); classic = dir(w.r, 'Roaming', 'Claude');
  let a = dir(w.r, 'Local', 'Claude-Data', 'claude_a'), b = dir(w.r, 'Local', 'Claude-Data', 'claude_b');
  used(a, 100); used(b, 200); used(classic, 300);
  fs.writeFileSync(path.join(classic, '.user-data-left.claude_a'), '');
  check(same(pick(w), { dir: a, others: [] }), 'the marker names the folder, over newer ones', JSON.stringify(pick(w)));
  fs.writeFileSync(path.join(classic, '.user-data-left.claude_b'), '');
  check(same(pick(w), { dir: b, others: [a] }), 'two markers: the one used last, and the other is listed', JSON.stringify(pick(w)));

  w = world(); a = dir(w.r, 'Local', 'Claude-Data', 'claude_a'); used(a, 100);
  fs.writeFileSync(path.join(w.localAppData, 'Claude-Data', 'README.txt'), '');
  fs.writeFileSync(path.join(dir(w.r, 'Roaming', 'Claude'), 'claude_desktop_config.json'), '{}');
  check(same(pick(w), { dir: a, others: [] }), 'no marker: a config some tool left in the old folder does not count', JSON.stringify(pick(w)));

  w = world(); classic = dir(w.r, 'Roaming', 'Claude'); used(classic, 100);
  fs.writeFileSync(path.join(classic, '.user-data-left.claude_gone'), '');
  dir(w.r, 'Local', 'Claude-Data', 'claude_empty');
  check(same(pick(w), { dir: classic, others: [] }), 'a marker for a folder that is gone, or a folder Desktop never used, is ignored', JSON.stringify(pick(w)));
}
if (WIN) {
  const { setup } = require('../setup');
  const classic = dir('Roaming', 'Claude');
  const a = dir('Local', 'Claude-Data', 'claude_a'), b = dir('Local', 'Claude-Data', 'claude_b');
  const cfg = path.join(a, 'claude_desktop_config.json');
  fs.writeFileSync(cfg, JSON.stringify({ mcpServers: { other: { command: 'x' } }, preferences: { p: 1 } }));
  fs.writeFileSync(path.join(a, 'Preferences'), '{}');
  fs.writeFileSync(path.join(b, 'Preferences'), '{}'); fs.utimesSync(path.join(b, 'Preferences'), 100, 100);
  const out = setup(['--desktop', '--no-panel']);
  const c = JSON.parse(fs.readFileSync(cfg, 'utf8'));
  check(c.mcpServers.conveyor && c.mcpServers.conveyor.args[0] === cli && c.mcpServers.other.command === 'x' && c.preferences.p === 1, 'setup adds conveyor there and keeps the rest', JSON.stringify(Object.keys(c.mcpServers)));
  check(fs.readdirSync(a).some(f => /\.bak-\d+$/.test(f)) && !fs.existsSync(path.join(classic, 'claude_desktop_config.json')), 'with a backup, and nothing in the old folder');
  check(out.includes(cfg) && out.includes(`Not changed: ${b}`), 'the output names the file and the folder not taken', out.replace(/\n/g, ' '));
}

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { }
console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
