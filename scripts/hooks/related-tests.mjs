#!/usr/bin/env node
// Claude Code PostToolUse hook (Edit|Write|MultiEdit): after a change under
// src/domain/, runs the unit tests that import it (`vitest related`), so a money
// or schedule mistake shows up on the edit, not at the end.
//
// Exit 0 = tests pass, or nothing to run. Exit 2 = tests failed; Claude Code shows
// stderr (the failing output) to the agent, which must fix it before moving on.
// Tests that could not start are reported as not run, never as passed or failed.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { locate, readHookFilePath, readStdin } from './hook-input.mjs';

/** True for TypeScript source in the till's domain layer (where money logic lives). */
export function isDomainSource(relPath) {
  return /^src\/domain\/.+\.ts$/.test(relPath) && !relPath.endsWith('.d.ts');
}

/** Tells the agent, without calling the edit a failure. */
function notRun(relPath, why) {
  const additionalContext = `The related tests for ${relPath} did not run: ${why}`;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext } }));
  return 0;
}

function main() {
  const filePath = readHookFilePath(readStdin());
  if (!filePath) return 0;
  const place = locate(filePath);
  if (!place || !isDomainSource(place.relPath)) return 0;
  const { root, relPath } = place;

  const vitest = join(root, 'node_modules', 'vitest', 'vitest.mjs');
  if (!existsSync(vitest)) return notRun(relPath, `vitest is not installed in ${root}. Run "npm ci" there first.`);
  const run = spawnSync(process.execPath, [vitest, 'related', relPath, '--run', '--reporter=dot'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 240_000,
  });
  if (run.error) return notRun(relPath, run.error.message);
  if (run.status === 0) return 0;
  const output = `${run.stdout ?? ''}${run.stderr ?? ''}`.trim().split('\n').slice(-60).join('\n');
  process.stderr.write(`Related tests failed after editing ${relPath}. Fix this before continuing.\n${output}\n`);
  return 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = main();
}
