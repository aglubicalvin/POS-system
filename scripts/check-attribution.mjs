#!/usr/bin/env node
// Rejects AI attribution in commit messages and PR text (AGENTS.md §16).
//
//   node scripts/check-attribution.mjs --message-file <file>       one commit message (lefthook commit-msg)
//   node scripts/check-attribution.mjs --range <base>..<head>      commits in a range (CI); commits
//                                                                  before the cutoff are listed, not checked
//   node scripts/check-attribution.mjs --pre-push                  commits being pushed, refs on stdin (lefthook pre-push)
//   node scripts/check-attribution.mjs --text-file <file> [label]  PR title/description (CI)
//
// It matches attribution, not mentions: writing about the rule in prose passes.
// Exit 0 when clean; exit 1 and list every offending line otherwise. No dependencies.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** The one place the cutoff lives: commits committed before this UTC date are pre-rule. */
export const CUTOFF_FILE = new URL('./attribution-cutoff.txt', import.meta.url);

const TOOL =
  'claude(?:[ -]code)?|anthropic|(?:github )?copilot|openai|chatgpt|gpt-?\\d[\\w.-]*|codex|cursor(?:agent)?|gemini|aider|codeium|windsurf|tabnine|codebuff|amazon q|codewhisperer|replit agent|bolt\\.new|v0|roo[ -]code|lovable|qodo|sourcegraph cody|perplexity|devstral|jetbrains junie';
// Short model names: they also turn up in ordinary image names and URLs, so a badge
// matches them only inside the "generated with" phrase.
const SHORT_MODEL = 'grok|deepseek|qwen|llama';
const AI_TOOL = `${TOOL}|${SHORT_MODEL}`;
// Tools whose name is also a person's name: a footer ("Generated with Cody") still
// names the tool, but a co-author trailer matches them only by their address.
const NAME_TOOL = 'cline|roo|kiro|trae|cody|mistral';
const FOOTER_TOOL = `${AI_TOOL}|${NAME_TOOL}`;
const BADGE_TOOL = `${TOOL}|${NAME_TOOL}`;
// After the tool name a footer may only add a model name, a version or a (note): never a sentence.
const FOOTER_TAIL = '(?:\\s+(?:opus|sonnet|haiku|fable|[\\w.-]*\\d[\\w.-]*|\\([^)]*\\)))*';
// Addresses that belong to an AI tool. A bare name such as "Devin" is a person's name
// too, so that tool is matched only by its address.
const AI_ADDRESS =
  'anthropic\\.com|cognition\\.ai|cognition-labs\\.com|devin\\.ai|devin-ai-integration\\[bot\\]|cline\\.bot|roocode\\.com|kiro\\.dev|trae\\.ai|sourcegraph\\.com|mistral\\.ai';
const AI = new RegExp(`\\b(?:${AI_TOOL})\\b|${AI_ADDRESS}`, 'i');
// An image names a tool from the badge list or its address, or says "generated with/by"
// any footer tool (separated by spaces, dashes, underscores or %20).
const BADGE = new RegExp(`\\b(?:${BADGE_TOOL})\\b|${AI_ADDRESS}`, 'i');
const BADGE_FOOTER = new RegExp(`generated(?:[-_ ]|%20)+(?:with|by)(?:[-_ ]|%20)+(?:${FOOTER_TOOL})\\b`, 'i');
// A co-author literally named "AI" (case-sensitive, so "Ai Tanaka" or "Kai" pass).
const AI_NAME = /\bAI\b/;

const RULES = [
  {
    // A git trailer, also block-quoted ("> "): the line IS the trailer, naming an AI
    // tool, its address, or a co-author called "AI".
    name: 'AI Co-Authored-By trailer',
    test: (line) => {
      const trailer = /^\s*(?:>\s*)*co-authored-by\s*:(.*)$/i.exec(line);
      return trailer !== null && (AI.test(trailer[1]) || AI_NAME.test(trailer[1]));
    },
  },
  {
    // A footer line that is only "Generated with/by <AI tool>" (plain, bold, emoji, or as a link).
    name: '"Generated with <AI tool>" line',
    test: (line) =>
      new RegExp(
        `^[\\s\\W]*generated (?:with|by)\\s+(?:\\[\\s*)?(?:${FOOTER_TOOL}|(?:an? )?ai(?: (?:tool|assistant|agent|model))?)\\b${FOOTER_TAIL}\\s*(?:\\]\\(\\S+\\))?[\\s.!*_]*$`,
        'i',
      ).test(line),
  },
  {
    // A link whose text is "Generated with/by <AI tool>", wherever it sits in a line.
    name: '"Generated with <AI tool>" link',
    test: (line) => new RegExp(`\\[\\s*[^\\]]*generated (?:with|by)\\s+(?:${FOOTER_TOOL})\\b[^\\]]*\\]\\(\\S+\\)`, 'i').test(line),
  },
  {
    // A badge: a Markdown or HTML image whose alt text or URL names an AI tool or "AI generated/assisted".
    name: 'AI badge',
    test: (line) =>
      [...line.matchAll(/!\[[^\]]*\]\([^)]*\)|<img\b[^>]*>/gi)].some(
        ([image]) =>
          BADGE.test(image) ||
          BADGE_FOOTER.test(image) ||
          /\bai[-_ %20]*(?:generated|assisted|powered)|made[-_ %20]+with[-_ %20]+ai\b/i.test(image),
      ),
  },
];

/**
 * Offending lines of one text, as [{ line, rule, text }]. Every line is checked,
 * Markdown headings included. Only a commit message ({ commitMessage: true }) skips
 * lines starting with "#": git's comment lines, which never reach the commit.
 */
export function findAttribution(text, { commitMessage = false } = {}) {
  const hits = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (commitMessage && /^#/.test(line)) return;
    const rule = RULES.find((r) => r.test(line));
    if (rule) hits.push({ line: index + 1, rule: rule.name, text: line.trim() });
  });
  return hits;
}

/** The cutoff as a UTC date string (YYYY-MM-DD), from attribution-cutoff.txt. */
export function readCutoff(file = CUTOFF_FILE) {
  const value = readFileSync(file, 'utf8').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
    throw new Error(`attribution cutoff must be a date like 2026-12-10, got '${value}'`);
  }
  return value;
}

/** True when a commit committed at `committedAtSeconds` (Unix time) falls under the rule. */
export function isCheckedCommit(committedAtSeconds, cutoff) {
  return committedAtSeconds * 1000 >= Date.parse(`${cutoff}T00:00:00Z`);
}

const ZERO_SHA = /^0+$/;

/**
 * The git-log revisions a pre-push hook must check, from the lines git writes on
 * its stdin ("<local ref> <local sha> <remote ref> <remote sha>"): remote..local
 * for an existing branch, every commit not on a remote for a new one, nothing for
 * a deletion.
 */
export function pushRevisions(stdin) {
  const revisions = [];
  for (const line of stdin.split(/\r?\n/)) {
    const [, localSha, , remoteSha] = line.trim().split(/\s+/);
    if (!localSha || ZERO_SHA.test(localSha)) continue;
    revisions.push(remoteSha && !ZERO_SHA.test(remoteSha) ? [`${remoteSha}..${localSha}`] : [localSha, '--not', '--remotes']);
  }
  return revisions;
}

function checkCommits(revisionArgs) {
  const cutoff = readCutoff();
  console.log(`checking commit messages committed on or after ${cutoff} (scripts/attribution-cutoff.txt)`);
  const log = execFileSync('git', ['log', '--format=%H%x00%ct%x00%cI%x00%B%x1e', ...revisionArgs], {
    encoding: 'utf8',
    maxBuffer: 64 << 20,
  });
  let found = 0;
  for (const record of log.split('\x1e')) {
    if (!record.trim()) continue;
    const [sha, committedAt, committedIso, body] = record.replace(/^\s+/, '').split('\0');
    if (!isCheckedCommit(Number(committedAt), cutoff)) {
      console.log(`commit ${sha.slice(0, 7)} (committed ${committedIso}): pre-rule, ignored`);
      continue;
    }
    const hits = findAttribution(body ?? '', { commitMessage: true });
    if (hits.length === 0) console.log(`commit ${sha.slice(0, 7)} (committed ${committedIso}): ok`);
    found += report(`commit ${sha.slice(0, 7)}`, hits);
  }
  return found;
}

/** A path in a form that ignores how many spaces it had, its slashes and (on Windows) its case. */
function loosePath(path) {
  const loose = resolve(path).replace(/\\/g, '/').replace(/\s+/g, ' ');
  return process.platform === 'win32' ? loose.toLowerCase() : loose;
}

/**
 * The commit message file named by --message-file. One argument is read as given.
 * lefthook passes {1} unquoted, so a path with spaces (for example a worktree of a
 * clone under "C:/Users/x/Business Store") arrives in pieces and the number of spaces
 * between them is lost: the pieces are accepted only as this repository's own
 * COMMIT_EDITMSG or MERGE_MSG, whose real path git gives. Anything else is null.
 */
export function messageFile(parts) {
  if (parts.length === 1) return parts[0];
  if (parts.length === 0) return null;
  const wanted = loosePath(parts.join(' '));
  for (const name of ['COMMIT_EDITMSG', 'MERGE_MSG']) {
    let real;
    try {
      real = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-path', name], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {
      return null;
    }
    if (real && loosePath(real) === wanted) return real;
  }
  return null;
}

function report(label, hits) {
  for (const hit of hits) console.error(`${label}:${hit.line}: ${hit.rule}: ${hit.text}`);
  return hits.length;
}

function main(argv) {
  const [mode, arg, label] = argv;
  let found = 0;
  if (mode === '--message-file') {
    const file = messageFile(argv.slice(1));
    if (file === null) {
      console.error(
        `--message-file: '${argv.slice(1).join(' ')}' arrived in pieces and is not this repository's commit message` +
          ' file (COMMIT_EDITMSG or MERGE_MSG), so it is not read. Quote a path that contains spaces.',
      );
      return 2;
    }
    found = report(file, findAttribution(readFileSync(file, 'utf8'), { commitMessage: true }));
  } else if (mode === '--text-file') {
    found = report(label ?? arg, findAttribution(readFileSync(arg, 'utf8'), { commitMessage: false }));
  } else if (mode === '--range') {
    found = checkCommits([arg]);
  } else if (mode === '--pre-push') {
    for (const revisions of pushRevisions(readFileSync(0, 'utf8'))) found += checkCommits(revisions);
  } else {
    console.error('usage: check-attribution.mjs --message-file <file> | --range <base>..<head> | --pre-push (refs on stdin) | --text-file <file> [label]');
    return 2;
  }
  if (found > 0) {
    console.error(
      `\n${found} line(s) of AI attribution found. AGENTS.md §16: commit messages, PR titles and descriptions carry no` +
        ' AI attribution (no AI Co-Authored-By trailers, no AI "generated" footers or links, no AI badges). Remove them and try again.',
    );
    return 1;
  }
  console.log('no AI attribution found');
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
