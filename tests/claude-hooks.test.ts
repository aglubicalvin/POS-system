import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// @ts-expect-error -- plain .mjs script without type declarations
import { locate, readHookFilePath } from '../scripts/hooks/hook-input.mjs';
// @ts-expect-error -- plain .mjs script without type declarations
import { isMigrationPath, migrationEditVerdict } from '../scripts/hooks/guard-migrations.mjs';
// @ts-expect-error -- plain .mjs script without type declarations
import { isDomainSource } from '../scripts/hooks/related-tests.mjs';

const guardScript = fileURLToPath(new URL('../scripts/hooks/guard-migrations.mjs', import.meta.url));
const relatedScript = fileURLToPath(new URL('../scripts/hooks/related-tests.mjs', import.meta.url));
const repoRoot = fileURLToPath(new URL('..', import.meta.url));

function runGuard(input: unknown, sessionFolder = repoRoot) {
  return spawnSync(process.execPath, [guardScript], {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_PROJECT_DIR: sessionFolder },
  });
}

describe('hook settings', () => {
  it('start node directly, with no shell: PowerShell does not expand $CLAUDE_PROJECT_DIR', () => {
    const { hooks } = JSON.parse(readFileSync(join(repoRoot, '.claude/settings.json'), 'utf8')) as {
      hooks: Record<string, { hooks: { command: string; args?: string[] }[] }[]>;
    };
    const commands = Object.values(hooks).flatMap((groups) => groups.flatMap((group) => group.hooks));
    expect(commands).toHaveLength(2);
    for (const { command, args } of commands) {
      expect(command).toBe('node');
      expect(args).toHaveLength(1);
      expect(args![0]).toMatch(/^\$\{CLAUDE_PROJECT_DIR\}\/scripts\/hooks\//);
      expect(existsSync(args![0]!.replace('${CLAUDE_PROJECT_DIR}', repoRoot))).toBe(true);
    }
  });
});

describe('hook input', () => {
  it('reads the edited file path from Claude Code hook JSON', () => {
    expect(readHookFilePath('{"tool_name":"Edit","tool_input":{"file_path":"/r/src/a.ts"}}')).toBe('/r/src/a.ts');
    // Claude Code opens "a.ts " as a.ts, so the hooks must see the same file.
    expect(readHookFilePath('{"tool_name":"Edit","tool_input":{"file_path":" /r/src/a.ts "}}')).toBe('/r/src/a.ts');
    expect(readHookFilePath('{"tool_name":"Edit","tool_input":{"file_path":"  "}}')).toBeNull();
    expect(readHookFilePath('{"tool_name":"Bash","tool_input":{"command":"ls"}}')).toBeNull();
    expect(readHookFilePath('not json')).toBeNull();
  });

  it('finds the checkout a file is in and its path there, for a new file too', () => {
    const root = realpathSync.native(repoRoot);
    expect(locate(join(repoRoot, 'src/domain/money.ts'))).toEqual({ root, relPath: 'src/domain/money.ts' });
    expect(locate(join(repoRoot, 'src/not-there-yet/new.ts'))).toMatchObject({ relPath: 'src/not-there-yet/new.ts' });
    expect(locate(join(tmpdir(), 'no-checkout-here.ts'))).toBeNull();
  });
});

/**
 * The guard must judge the file, not where the session was started: sessions
 * start in the main checkout and edit files in worktrees (AGENTS.md, Workflow).
 */
describe('migration guard, in a repository with a second checkout', () => {
  const APPLIED = 'supabase/migrations/0001_first.sql';
  let dir: string;
  let main: string;
  let worktree: string;
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', main, '-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe' });
  const guard = (file: string) => runGuard({ tool_name: 'Edit', tool_input: { file_path: file } }, main).status;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'guard-'));
    main = join(dir, 'main checkout');
    worktree = join(dir, 'worktree');
    mkdirSync(join(main, 'supabase/migrations'), { recursive: true });
    writeFileSync(join(main, APPLIED), 'select 1;\n');
    git('init', '-q');
    git('add', '.');
    git('commit', '-q', '--no-verify', '-m', 'first migration');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    git('worktree', 'add', '-q', '--detach', worktree);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

  it('blocks an applied migration in a worktree when the session started in the main checkout', () => {
    expect(guard(join(main, APPLIED))).toBe(2);
    expect(guard(join(worktree, APPLIED))).toBe(2);
  });

  it('blocks it under another spelling of its path', () => {
    expect(guard(`${worktree}/docs/../${APPLIED}`)).toBe(2);
    expect(guard(join(worktree, 'Supabase/MIGRATIONS/0001_First.SQL'))).toBe(2);
  });

  it('blocks writing it again after it was deleted from disk, and allows the next number', () => {
    rmSync(join(worktree, APPLIED));
    expect(guard(join(worktree, APPLIED))).toBe(2);
    expect(guard(join(worktree, 'supabase/migrations/0002_second.sql'))).toBe(0);
  });

  it('protects a migration that exists when origin/main is unknown', () => {
    git('update-ref', '-d', 'refs/remotes/origin/main');
    expect(guard(join(main, APPLIED))).toBe(2);
    expect(guard(join(main, 'supabase/migrations/0002_second.sql'))).toBe(0);
  });
});

describe('migration guard', () => {
  it('recognises Supabase migration files only', () => {
    expect(isMigrationPath('supabase/migrations/0005_customers_payroll_hirepurchase.sql')).toBe(true);
    expect(isMigrationPath('supabase/migrations/0005_customers_payroll_hirepurchase.rollback.sql')).toBe(true);
    expect(isMigrationPath('supabase/migrations/../migrations/0001_a.sql')).toBe(true);
    expect(isMigrationPath('supabase/seed.sql')).toBe(false);
    expect(isMigrationPath('src/db/migrations.ts')).toBe(false);
  });

  it('blocks editing a migration that is already on main, and allows a new one', () => {
    expect(migrationEditVerdict('supabase/migrations/0005_x.sql', { onMain: true }).allowed).toBe(false);
    expect(migrationEditVerdict('supabase/migrations/0010_new.sql', { onMain: false }).allowed).toBe(true);
    expect(migrationEditVerdict('src/domain/money.ts', { onMain: true }).allowed).toBe(true);
  });

  it('fails closed: when main cannot be checked, an existing migration is protected', () => {
    expect(migrationEditVerdict('supabase/migrations/0005_x.sql', { onMain: null, existsOnDisk: true }).allowed).toBe(false);
    expect(migrationEditVerdict('supabase/migrations/0010_new.sql', { onMain: null, existsOnDisk: false }).allowed).toBe(true);
  });

  it('as a hook: exits 2 with a reason for an applied migration, 0 otherwise', () => {
    const blocked = runGuard({
      tool_name: 'Edit',
      tool_input: { file_path: `${repoRoot}supabase/migrations/0005_customers_payroll_hirepurchase.sql` },
    });
    expect(blocked.status).toBe(2);
    expect(blocked.stderr).toMatch(/new migration/i);

    const allowed = runGuard({ tool_name: 'Edit', tool_input: { file_path: `${repoRoot}src/domain/money.ts` } });
    expect(allowed.status).toBe(0);

    const fresh = runGuard({ tool_name: 'Write', tool_input: { file_path: `${repoRoot}supabase/migrations/9999_not_real.sql` } });
    expect(fresh.status).toBe(0);

    expect(runGuard('garbage').status).toBe(0);
  });
});

describe('related tests hook', () => {
  it('runs only for till domain source files', () => {
    expect(isDomainSource('src/domain/money.ts')).toBe(true);
    expect(isDomainSource('src/domain/sales.ts')).toBe(true);
    expect(isDomainSource('src/ui/server.ts')).toBe(false);
    expect(isDomainSource('src/domain/notes.md')).toBe(false);
    expect(isDomainSource('tests/money.test.ts')).toBe(false);
  });

  it('says the tests did not run, not that they failed, in a checkout without node_modules', () => {
    const checkout = mkdtempSync(join(tmpdir(), 'related-'));
    try {
      mkdirSync(join(checkout, '.git'));
      mkdirSync(join(checkout, 'src/domain'), { recursive: true });
      const file = join(checkout, 'src/domain/money.ts');
      writeFileSync(file, 'export {};\n');
      const run = spawnSync(process.execPath, [relatedScript], { input: JSON.stringify({ tool_input: { file_path: file } }), encoding: 'utf8' });
      expect(run.status).toBe(0);
      expect(run.stderr).toBe('');
      const { hookSpecificOutput } = JSON.parse(run.stdout) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
      expect(hookSpecificOutput.hookEventName).toBe('PostToolUse');
      expect(hookSpecificOutput.additionalContext).toMatch(/did not run.*npm ci/s);
    } finally {
      rmSync(checkout, { recursive: true, force: true });
    }
  });
});
