#!/usr/bin/env node
// Claude Code PreToolUse hook (Edit|Write|MultiEdit): blocks changes to a Supabase
// migration that is already on main. AGENTS.md §2: never edit an applied migration;
// write a new one (and its rollback) instead.
//
// Exit 0 = allow. Exit 2 = block; Claude Code shows stderr to the agent.
// When main can't be checked (no origin/main, git missing), it fails closed for
// files that already exist and stays open for new files.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { readHookFilePath, readStdin, repoRoot, toRepoRelative } from './hook-input.mjs';

const MIGRATION = /^supabase\/migrations\/(?:[^/]+\/)*\d{4}_[^/]+\.sql$/;

/** True for supabase/migrations/NNNN_*.sql, rollbacks included. */
export function isMigrationPath(relPath) {
  const parts = [];
  for (const part of relPath.split('/')) {
    if (part === '..') parts.pop();
    else if (part !== '.' && part !== '') parts.push(part);
  }
  return MIGRATION.test(parts.join('/'));
}

/**
 * @param {string} relPath repo-relative path
 * @param {{ onMain: boolean | null, existsOnDisk?: boolean }} state
 *   onMain: true/false when origin/main was checked, null when it could not be.
 */
export function migrationEditVerdict(relPath, { onMain, existsOnDisk = false }) {
  if (!isMigrationPath(relPath)) return { allowed: true };
  const applied = onMain === null ? existsOnDisk : onMain;
  if (!applied) return { allowed: true };
  return {
    allowed: false,
    reason:
      `${relPath} is already on main, so it may be applied somewhere. ` +
      'Do not edit it: write a new migration (next number) with its .rollback.sql instead. ' +
      'See AGENTS.md §2 and .claude/skills/create-migration.',
  };
}

function isOnMain(root, relPath) {
  try {
    execFileSync('git', ['-C', root, 'cat-file', '-e', `origin/main:${relPath}`], { stdio: 'ignore' });
    return true;
  } catch (error) {
    // Exit 128 also covers "origin/main unknown"; tell the two apart.
    try {
      execFileSync('git', ['-C', root, 'rev-parse', '--verify', '--quiet', 'origin/main'], { stdio: 'ignore' });
      return false;
    } catch {
      return null;
    }
  }
}

function main() {
  const filePath = readHookFilePath(readStdin());
  if (!filePath) return 0;
  const root = repoRoot();
  const relPath = toRepoRelative(filePath, root);
  if (!relPath || !isMigrationPath(relPath)) return 0;
  const verdict = migrationEditVerdict(relPath, {
    onMain: isOnMain(root, relPath),
    existsOnDisk: existsSync(join(root, relPath)),
  });
  if (verdict.allowed) return 0;
  process.stderr.write(`Blocked: ${verdict.reason}\n`);
  return 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = main();
}
