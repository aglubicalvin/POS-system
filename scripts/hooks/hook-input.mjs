// Shared helpers for the Claude Code hooks in .claude/settings.json.
// Claude Code passes one JSON object on stdin; the edited file is tool_input.file_path.
// No dependencies, so the hooks start fast on the till PCs and in CI.
import { readFileSync } from 'node:fs';

/** The edited file's path from hook JSON, or null when there is none or the input is not JSON. */
export function readHookFilePath(raw) {
  try {
    const input = JSON.parse(raw);
    const path = input?.tool_input?.file_path;
    return typeof path === 'string' && path.length > 0 ? path : null;
  } catch {
    return null;
  }
}

function normalize(path) {
  return path.replace(/\\/g, '/').replace(/\/+$/, '');
}

const isAbsolute = (path) => path.startsWith('/') || /^[a-zA-Z]:\//.test(path);

/**
 * The path relative to the repository root, with forward slashes, or null when it is outside it.
 * Windows paths compare case-insensitively, as the file system does.
 */
export function toRepoRelative(filePath, repoRoot) {
  const file = normalize(filePath);
  if (!isAbsolute(file)) return file.replace(/^\.\//, '');
  const root = normalize(repoRoot);
  const windows = /^[a-zA-Z]:\//.test(root);
  const [f, r] = windows ? [file.toLowerCase(), root.toLowerCase()] : [file, root];
  if (!f.startsWith(`${r}/`)) return null;
  return file.slice(root.length + 1);
}

/** Reads all of stdin synchronously (hooks get a small JSON object). */
export function readStdin() {
  try {
    return readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

/** The repository root: CLAUDE_PROJECT_DIR when Claude Code sets it, else the working directory. */
export function repoRoot() {
  return process.env.CLAUDE_PROJECT_DIR || process.cwd();
}
