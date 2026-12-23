# AGENTS — AI Coding Agent Rules

This repository runs **no agents at runtime**: the product has no model calls, no
tool-using services and no MCP servers. This file governs *development-time*
coding agents working on the codebase. Anything here is a convention for
contributors (human or AI), not a runtime component.

## 1. Agent roles

| Role | Purpose | May write |
| --- | --- | --- |
| `code-agent` | Implement features/fixes in one layer (till domain, Ktor server, admin app) | source + tests in that layer |
| `migration-agent` | Author `supabase/migrations/NNNN_*.sql` (+ rollback) | migrations only |
| `qa-agent` | Add/adjust tests, run suites, report failures | tests and fixtures only |
| `docs-agent` | Keep `docs/`, `README.md` and this set accurate | Markdown only |
| `release-agent` | Verify gates, assemble release evidence | nothing (read-only) |

## 2. Responsibilities and capabilities

- `code-agent`: reads the layer, makes the smallest change that satisfies the
  request, keeps money logic in `src/domain` and authorization in SQL. Must not
  weaken assertions, swallow errors, or add suppressions to make a check pass.
- `migration-agent`: writes forward SQL **and** the matching `*.rollback.sql`,
  keeps `search_path = ""` on `SECURITY DEFINER` functions, targets policies
  explicitly (`TO authenticated`), and never edits an applied migration.
- `qa-agent`: reproduces a failure before fixing it, runs the narrowest covering
  suite, and reports exactly what ran and what did not.
- `docs-agent`: documents behaviour that exists; future work is labelled as such.
- `release-agent`: never mutates production; produces fingerprints and diffs.

## 3. Tools and MCP servers

| Tool | Allowed use |
| --- | --- |
| `git` | Read history, create commits when asked; never force-push |
| Gradle wrapper | Build/test the Kotlin server |
| `npx vitest`, `npx tsc` | TS suites and typecheck |
| Supabase CLI (`db query`, `projects …`) | Dev/verify projects only, read-first |
| `server/tools/ProbeState.java` | Read-only parity audits (requires `PROBE_CONFIRM=yes`) |
| `server/tools/ApplyMigration.java` | Transaction-scoped migration apply on a test DB |

One MCP server is configured, for development only: `context7` in `.mcp.json`, for
public library documentation (no credentials, no database access). Never send it
code, credentials or customer data. No database MCP server is configured; see
`MCP.md` §3 for why, and for the rules any new server must meet.

## 4. Triggers and execution conditions

Run an agent when: a failing check exists, a migration must be authored, a
document no longer matches the code, or a release gate needs evidence. Do **not**
run feature work while the release gates in `docs/production-readiness.md` are
open unless the user explicitly reprioritizes.

## 5. Input and output formats

- Input: a scoped task naming the layer, the acceptance check and the files that
  may change.
- Output: a diff, the commands run with exit codes, and a short report of
  limitations. No narrative claims that are not backed by a command.

## 6. Prompt templates

```
ROLE: code-agent
TASK: <one sentence>
LAYER: till-domain | ktor-server | admin-mobile | scripts
ACCEPTANCE: <command that must exit 0>
CONSTRAINTS: money in integer pesewas; no new deps without justification;
             do not touch supabase/migrations; keep authorization in SQL/RLS.
```

```
ROLE: migration-agent
TASK: add <change>
FILES: supabase/migrations/NNNN_<name>.sql + NNNN_<name>.rollback.sql
ACCEPTANCE: CleanReplayMigrationTest + AdminMigrationTest pass;
            ProbeState fingerprint updated in docs/production-readiness.md.
CONSTRAINTS: idempotent (if not exists), explicit TO authenticated policies,
             search_path = "" on SECURITY DEFINER, no edits to applied files.
```

## 7. Collaboration and handoffs

`code-agent → qa-agent` (tests) → `release-agent` (gates). `migration-agent` hands
the fingerprint delta to `docs-agent`. A handoff must include: what changed, the
command that proves it, and anything that could not be verified.

## 8. Memory and context management

- Source of truth is the repository, not chat history: re-read files before
  editing them.
- Durable facts belong in `docs/` (audit, readiness, this set), never only in the
  conversation.
- Prefer pinned artifacts (`contract/events.json`, `schema.sql`) over prose.

## 9. Guardrails and safety rules

1. Never run destructive commands against production; never apply migrations to
   production without explicit authorization and a closed release gate.
2. Never disable or weaken tests, RLS, CHECK constraints or `search_path` pinning
   to make something pass.
3. Never print secrets. `.env` is git-ignored; keys belong in a secret store.
4. Never add a service-role key to the admin/mobile bundle.
5. Use an isolated database for migration work; the verify project is disposable,
   the dev project holds data.
6. Commit only files that belong to the task; keep scratch artifacts untracked.

## 10. Error handling and retry

- Fix the cause; do not retry a failing migration blindly. Re-run after a fix and
  report the second result separately from the first.
- On a transient network failure, retry once, then report the blocker.
- A failed apply must leave no partial object: use one transaction per file.

## 11. Logging and observability

- Server logs unhandled exceptions with the request context and returns a generic
  500 body.
- Agents report commands, exit codes and failure text verbatim (never "tests
  pass" without the counts).

## 12. Human-in-the-loop checkpoints

- Any production change, migration to production, credential rotation, project
  creation/deletion, or `git push`.
- Any decision that changes money semantics, authorization, or public API shape.
- Any rollback or data-restoring operation.

## 13. Scalability considerations

Keep changes layer-local; prefer additive endpoints and new migrations over edits.
If a change spans till + server + database, split it into tasks that each end with
a green check, so a failed step never leaves two layers out of sync.

## 14. Example workflows

**Add a field to a sale.** migration-agent authors 0010 + rollback; code-agent
updates DTO/validation in Kotlin and the SQLite dialect in `src/db/schema.ts`;
qa-agent updates `tests/schema.test.ts` (canonical comparison) and
`CleanReplayMigrationTest`; docs-agent updates `DATABASE.md` and the fingerprint.

**Fix an E2E failure.** qa-agent reproduces with `npm run e2e:supabase`, isolates
whether it is schema, RLS or script logic, fixes the cause, re-runs only that
suite, and reports the before/after evidence.

## 15. Worktrees, scratch and identity

- **Never under Temp.** Do not create clones, worktrees, scratch copies or build
  output under `%TEMP%`, `%LOCALAPPDATA%\Temp`, `C:\Windows\Temp` or `/tmp`:
  Windows maintenance cleanup deletes them.
- **Location.** Use `C:\work\pos\<task-name>`. Record the path, base SHA and
  branch in every report.
- **No unsaved work.** Uncommitted work must not live only in a worktree. Back it
  up outside Temp, or commit it to a local branch, before ending a session.
- **Leave other worktrees alone.** Never run `git worktree prune`/`remove`,
  `reset`, `clean` or `checkout` over another worktree without explicit
  authorization.
- **Identity.** Author-side agents act only as `aglubicalvin`. Never sign in as,
  or act for, a reviewer account.
- **Android native builds on Windows.** Use a short-path detached worktree (for
  example `C:\w\<short>`): React Native's CMake/ninja output exceeds MAX_PATH
  under `C:\work\pos\…`. Do not use `subst`: Gradle resolves it back to `C:` and
  the build fails on mixed roots. Never run `expo prebuild` in a tracked checkout
  without checking `git diff` afterwards: it can silently edit `app.json` and
  `package.json`.

## 16. Attribution

- Commit messages, PR titles and PR descriptions carry **no AI attribution**: no
  `Co-Authored-By` trailers naming an AI tool or its email, no "Generated with …"
  lines, no AI badges or links.
- **Tracked files** (code, docs, comments) carry no AI attribution either. That
  is a rule for agents and reviewers, **not machine-checked**: the hook and CI
  below read only commit messages and the PR title and description. A file scan
  is left out because the checker's own tests must contain the patterns it
  rejects.
- **Enforced three ways.**
  1. `.claude/settings.json` turns off Claude Code's own attribution.
  2. The hooks in `lefthook.yml`: run `lefthook install` once per clone
     (lefthook from <https://lefthook.dev>, e.g. `npm install -g lefthook`).
     Its commit-msg hook rejects such messages, and its pre-push hook checks
     every commit being pushed.
  3. CI. A hook can be skipped with `--no-verify`, so CI
     (`.github/workflows/attribution.yml`) always checks the PR title and
     description (every line, Markdown headings included), checks the PR's
     commit messages committed on or after the cutoff, and lists offending
     lines. Only commit messages skip lines starting with `#` (git comments).
- **Cutoff.** One date in `scripts/attribution-cutoff.txt` (UTC). Commits
  committed before it are pre-rule: CI lists them as "pre-rule, ignored". It is
  the day the rule was adopted (2026-12-10), so the rule's own commits are
  checked too; it does not move to the merge date.
- **What counts.** Attribution, not mentions: a `Co-Authored-By:` trailer (also
  block-quoted with `>`) naming an AI tool, its address, or a co-author called
  `AI`; a footer line or link "Generated with/by <AI tool>"; or an image badge
  naming AI. Tools whose name is also a person's name are matched in a trailer
  only by their address, but still in a footer, link or badge. Short model
  names that also appear in ordinary image names and URLs count in a badge only
  inside the "generated with/by" phrase. Writing about the rule in prose passes. The tool list cannot be
  complete; reviewers still read the text.
- All run `node scripts/check-attribution.mjs`; run it by hand with
  `--message-file <file>`, `--range <base>..<head>`, `--pre-push` (refs on
  stdin) or `--text-file <file>`. A `--message-file` path that arrives in
  pieces (the hook passes it unquoted) is read only if it is the repository's
  own `COMMIT_EDITMSG` or `MERGE_MSG`; otherwise the check fails closed.
- History is never rewritten to remove old trailers; squash-merge messages drop them.

## 17. Project skill: pos-engineering-rules

Every task in this repository follows `.claude/skills/pos-engineering-rules/SKILL.md`:

- no AI attribution anywhere;
- Capacitor for the Android app, with a migration plan approved before the Expo
  app is touched;
- reusable modules with tests next to them;
- use of the installed code and UI skills.

Read it before writing code, building UI, committing, opening a PR or pushing,
and run its checklist before every commit and push.

## 18. Claude Code automations for money work

Added for the hire-purchase and payroll-deduction work. Development-time only.

| Kind | File | What it does |
| --- | --- | --- |
| Hook (before edits) | `scripts/hooks/guard-migrations.mjs` | Stops Claude Code's edit tools from changing a `supabase/migrations/NNNN_*.sql` file that is already on `main` (§2), in every worktree. New migrations are allowed. It checks `origin/main` as last fetched, so it doesn't protect a migration that is only on a local `main`, or that was merged since the last `git fetch`. It doesn't see shell commands either: the review still has to. |
| Hook (after edits) | `scripts/hooks/related-tests.mjs` | After a change under `src/domain/`, runs `vitest related` on it and reports failures, or that the tests could not run, to the agent. |
| Skill (owner runs it) | `.claude/skills/create-migration/` | `/create-migration`: next number, forward SQL plus rollback, security rules, tests on a disposable database. |
| Skill (loaded by the agent) | `.claude/skills/hire-purchase-rules/` | The money rules for contracts, instalments, payroll deductions and customers, and the open decisions to ask the owner about. |
| Subagent | `.claude/agents/money-reviewer.md` | Read-only review of money changes before the human review. |
| MCP server | `.mcp.json` → `context7` | Public library documentation (Electron, Capacitor, Expo…). No credentials; see `MCP.md` §3. |

Both hooks are wired in `.claude/settings.json`, need Node 24, and are tested in
`tests/claude-hooks.test.ts`. They add checks; they never replace the human
review or the CI gates.
