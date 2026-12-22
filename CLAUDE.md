# CLAUDE.md

Start with `AGENTS.md`: it holds the roles, guardrails and workflow for this repository.

## Project skill: applies to every task

Every task here follows the project skill
`.claude/skills/pos-engineering-rules/SKILL.md`:

- no AI attribution in commits, PRs, code or docs;
- Capacitor for the Android app;
- reusable modules with their own tests;
- use of the installed code and UI skills.

Load it before writing code, building UI, committing, opening a PR or pushing.
Run its checklist before every commit and push.
