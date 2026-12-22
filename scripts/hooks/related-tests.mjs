#!/usr/bin/env node
// Claude Code PostToolUse hook (Edit|Write|MultiEdit): after a change under
// src/domain/, runs the unit tests that import it (`vitest related`), so a money
// or schedule mistake shows up on the edit, not at the end.
//
// Exit 0 = tests pass or nothing to run. Exit 2 = tests failed; Claude Code shows
// stderr (the failing output) to the agent, which must fix it before moving on.
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { readHookFilePath, readStdin, repoRoot, toRepoRelative } from './hook-input.mjs';

/** True for TypeScript source in the till's domain layer (where money logic lives). */
export function isDomainSource(relPath) {
  return /^src\/domain\/.+\.ts$/.test(relPath) && !relPath.endsWith('.d.ts');
}

function main() {
  const filePath = readHookFilePath(readStdin());
  if (!filePath) return 0;
  const root = repoRoot();
  const relPath = toRepoRelative(filePath, root);
  if (!relPath || !isDomainSource(relPath)) return 0;

  const vitest = join(root, 'node_modules', 'vitest', 'vitest.mjs');
  const run = spawnSync(process.execPath, [vitest, 'related', relPath, '--run', '--reporter=dot'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 240_000,
  });
  if (run.error) {
    process.stderr.write(`Could not run the related tests for ${relPath}: ${run.error.message}\n`);
    return 0;
  }
  if (run.status === 0) return 0;
  const output = `${run.stdout ?? ''}${run.stderr ?? ''}`.trim().split('\n').slice(-60).join('\n');
  process.stderr.write(`Related tests failed after editing ${relPath}. Fix this before continuing.\n${output}\n`);
  return 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = main();
}
