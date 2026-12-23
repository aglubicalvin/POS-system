// Shared helpers for the Claude Code hooks in .claude/settings.json.
// Claude Code passes one JSON object on stdin; the edited file is tool_input.file_path.
// No dependencies, so the hooks start fast on the till PCs and in CI.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';

/** The edited file's path from hook JSON, or null when there is none or the input is not JSON. */
export function readHookFilePath(raw) {
  try {
    const input = JSON.parse(raw);
    const path = input?.tool_input?.file_path;
    // Trimmed, as Claude Code does before it opens the file: "0005_x.sql " is 0005_x.sql.
    return typeof path === 'string' && path.trim() !== '' ? path.trim() : null;
  } catch {
    return null;
  }
}

/** One file, one name: '..' folded and, as Windows allows them, other letter case, short names and links resolved. */
function realName(path) {
  const file = resolve(path);
  if (existsSync(file)) return realpathSync.native(file);
  const folder = dirname(file);
  return existsSync(folder) ? join(realpathSync.native(folder), basename(file)) : file;
}

/**
 * The checkout an edited file is in and its path there, with forward slashes, or
 * null when it is in none. That is not always the session's own folder: sessions
 * started in the main checkout also edit files in worktrees.
 */
export function locate(filePath) {
  const file = realName(filePath);
  let root = dirname(file);
  while (!existsSync(join(root, '.git'))) {
    const parent = dirname(root);
    if (parent === root) return null;
    root = parent;
  }
  return { root, relPath: relative(root, file).replaceAll('\\', '/') };
}

/** Reads all of stdin synchronously (hooks get a small JSON object). */
export function readStdin() {
  try {
    return readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}
