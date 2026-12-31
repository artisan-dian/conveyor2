'use strict';
/*
 * conveyor_init for a folder the user names from outside it (the pane's Add
 * project): the same setup, answered as { ok, lines } for a small pane.
 */
const os = require('os');
const path = require('path');
const { init } = require('./init');
const { resolveRepo } = require('./server');

function addProject(folder) {
  // "Copy as path" in Windows Explorer wraps the path in quotes.
  const given = String(folder || '').trim().replace(/^"(.*)"$/, '$1').replace(/^~(?=$|[\\/])/, os.homedir());
  try {
    // A relative path would be read against whatever folder the caller runs in.
    if (!path.isAbsolute(given)) throw new Error('give the full path of the project folder');
    const repo = resolveRepo(given);
    const res = init({ repo });
    if (!res.written) {
      return { ok: true, lines: [`${repo} is already set up.`, ...res.problems.map(p => `Fix: ${p}`)] };
    }
    return {
      ok: true,
      lines: [
        `Set up ${repo} (${res.stack} project).`,
        ...res.guessed,
        ...res.questions.map(q => `Answer: ${q}`),
        ...res.problems.map(p => `Fix: ${p}`),
        ...res.suggest,
        'tracker.provider is none: set it to jira to run tickets by key.',
        'Review .conveyor/config.yml, commit it, then run conveyor_doctor.',
      ],
    };
  } catch (e) {
    return { ok: false, lines: [`Not set up: ${e.message}`] };
  }
}

module.exports = { addProject };
