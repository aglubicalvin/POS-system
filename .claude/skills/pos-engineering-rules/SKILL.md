---
name: pos-engineering-rules
description: "Rules for all coding, UI, commit, PR and push work in the Business Store Till / POS-system repo: no AI attribution anywhere, Capacitor for the Android app, reusable modules, and use the installed code and UI skills. Use before writing code, building UI, committing, opening a PR or pushing."
---

# POS engineering rules

These rules apply to every task in this repository, on top of `AGENTS.md`. When a
rule here and a request seem to conflict, stop and ask the owner.

## Rule 1: No AI attribution, ever

- Never write "Generated with Claude Code", "🤖 Generated with …", a
  `Co-Authored-By:` trailer naming Claude, Codex, Codebuff, Copilot or any other AI
  tool, or any AI tool's name, link, badge or trailer as attribution. That covers
  commit messages, PR titles, PR bodies, PR comments, code comments, docs,
  changelogs and release notes.
- Commits and PRs are authored by the repository owner (`aglubicalvin`) only.
- Before every push:
  1. Run `git log origin/<branch>..HEAD --format=%B` (for a new branch,
     `git log origin/main..HEAD --format=%B`) and read every message.
  2. Read the PR title and body.
  3. Run `node scripts/check-attribution.mjs --range origin/main..HEAD`, and
     `--text-file <file>` on the PR text.
- If anything AI-related is found, stop. Fix it by rewording or amending only
  commits that are **not yet pushed**, then tell the owner what you changed.
  Never force-push or rewrite history that is already pushed without asking first.
- This is enforced three ways. A missing hook is not a reason to skip the manual check:
  - `.claude/settings.json` turns off Claude Code's own attribution.
  - `lefthook.yml` runs the check on `commit-msg` and `pre-push`.
  - `.github/workflows/attribution.yml` runs it in CI.

## Rule 2: The Android app uses Capacitor

- The Android app is to be a Capacitor app (`@capacitor/core`,
  `@capacitor/android`) wrapping the web UI. New Android work goes there, not
  into React Native or Expo.
- Today `admin-mobile/` is still an Expo app. Before any migration:
  1. Inspect `admin-mobile/` and the open PRs #4 and #6.
  2. Write a short migration plan covering:
     - what is reused and what is dropped;
     - the package id `io.github.aglubicalvin.adminmobile`;
     - secure storage and biometrics;
     - build steps on Windows with short paths (`AGENTS.md` §15).
  3. Get the owner's approval. Never delete or replace the Expo app before the
     owner approves the plan.
- Adding a Capacitor dependency is a new package: name it, give its version and
  say why, and ask first.

## Rule 3: Build everything as reusable modules

- **One job per module.** Every feature lives in its own folder or file, with a
  small public interface (for example an `index.ts` that exports only what
  others need).
- **Shared UI.** Build each UI piece once and share it between the till, the
  admin web app and the Capacitor app. This covers the login form, PIN pad,
  payment picker, product search/scan box, receipt preview, money input in
  pesewas and approval dialog.
- **Shared logic.** Auth/session, money formatting, permissions, the API client
  and validation live in shared modules.
  - Before writing something new, search the repo (`rg`) for an existing module
    and reuse or extend it. Never copy-paste a second version.
  - Money is always integer pesewas, and money logic stays in `src/domain`.
- **Tests.** Each module ships with its own tests next to it, or in `tests/`
  named after it where the layer already keeps tests there. Behaviour changes
  are test-first (red, then green).

## Rule 4: Use the installed code and UI skills

- **Find them.** Before any UI or code task, list the installed skills and use
  every one that applies.
  - UI work: `frontend-design`, `ui-ux-pro-max`, the 21st.dev component skill
    (`21st`) and `framer-motion-animator` for motion.
  - Code work: any code-review, testing, security, refactor or debugging skill.
- **Keep the project's limits.** A skill's suggestion never overrides them: for
  example, no new package without asking, and CSS-only work stays CSS-only.
  Carry the skill's guidance over to the stack in use.
- **Say what you used.** Name the skills you used in your reply to the owner.
  Never name them in commits, PRs, code or docs.

## Checklist: before every commit and push

Run this list every time:

1. [ ] Only files that belong to the task are staged (`git status`, `git diff --cached`).
2. [ ] Tests for the change ran, and their command, exit code and counts are noted for the report.
3. [ ] The commit message has no AI trailer, no "Generated with" line and no AI link or badge.
4. [ ] New code sits in a module with a small interface, reuses existing modules, and has tests next to it.
5. [ ] Before a push, `git log origin/<branch>..HEAD --format=%B` (or `origin/main..HEAD` for a new branch) has been read, and `node scripts/check-attribution.mjs --range origin/main..HEAD` exits 0.
6. [ ] The PR title and body have been checked with `--text-file` and shown to the owner before the first push.
7. [ ] Nothing already pushed is rewritten, and nothing is force-pushed, without the owner's yes.
8. [ ] The reply to the owner names the skills used.
