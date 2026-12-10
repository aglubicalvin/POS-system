#!/usr/bin/env node
// Rejects AI attribution in commit messages and PR text (AGENTS.md §16).
//
//   node scripts/check-attribution.mjs --message-file <file>   one commit message (lefthook commit-msg)
//   node scripts/check-attribution.mjs --range <base>..<head>  every commit in a range (CI)
//   node scripts/check-attribution.mjs --text-file <file> [label]  PR title/description (CI)
//
// Exit 0 when clean; exit 1 and list every offending line otherwise. No dependencies.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const AI = '(claude|anthropic|copilot|openai|chatgpt|gpt-\\d|codex|cursor|gemini|devin|aider|codeium|windsurf|tabnine|codebuff)';
const RULES = [
  { name: 'AI Co-Authored-By trailer', re: new RegExp(`^\\s*co-authored-by:.*${AI}`, 'i') },
  { name: '"Generated with" line', re: /generated with/i },
  { name: 'AI tool email', re: /noreply@anthropic\.com/i },
  { name: 'AI tool link', re: /claude\.(com|ai)\/(claude-)?code/i },
];

/** Offending lines of one text, as [{ line, rule, text }]. Git comment lines (#) are ignored. */
export function findAttribution(text) {
  const hits = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (/^#/.test(line)) return;
    const rule = RULES.find((r) => r.re.test(line));
    if (rule) hits.push({ line: index + 1, rule: rule.name, text: line.trim() });
  });
  return hits;
}

function report(label, hits) {
  for (const hit of hits) console.error(`${label}:${hit.line}: ${hit.rule}: ${hit.text}`);
  return hits.length;
}

const [mode, arg, label] = process.argv.slice(2);
let found = 0;
if (mode === '--message-file' || mode === '--text-file') {
  found = report(label ?? arg, findAttribution(readFileSync(arg, 'utf8')));
} else if (mode === '--range') {
  const log = execFileSync('git', ['log', '--format=%H%x00%B%x1e', arg], { encoding: 'utf8', maxBuffer: 64 << 20 });
  for (const record of log.split('\x1e')) {
    if (!record.trim()) continue;
    const [sha, body] = record.replace(/^\s+/, '').split('\0');
    found += report(`commit ${sha.slice(0, 7)}`, findAttribution(body ?? ''));
  }
} else {
  console.error('usage: check-attribution.mjs --message-file <file> | --range <base>..<head> | --text-file <file> [label]');
  process.exit(2);
}

if (found > 0) {
  console.error(
    `\n${found} line(s) of AI attribution found. AGENTS.md §16: commit messages, PR titles and descriptions carry no` +
      ' AI attribution (no AI Co-Authored-By trailers, no "Generated with" lines). Remove them and try again.',
  );
  process.exit(1);
}
console.log('no AI attribution found');
