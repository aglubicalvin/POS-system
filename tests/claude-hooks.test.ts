import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// @ts-expect-error -- plain .mjs script without type declarations
import { toRepoRelative, readHookFilePath } from '../scripts/hooks/hook-input.mjs';
// @ts-expect-error -- plain .mjs script without type declarations
import { isMigrationPath, migrationEditVerdict } from '../scripts/hooks/guard-migrations.mjs';
// @ts-expect-error -- plain .mjs script without type declarations
import { isDomainSource } from '../scripts/hooks/related-tests.mjs';

const guardScript = fileURLToPath(new URL('../scripts/hooks/guard-migrations.mjs', import.meta.url));
const repoRoot = fileURLToPath(new URL('..', import.meta.url));

function runGuard(input: unknown) {
  return spawnSync(process.execPath, [guardScript], {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_PROJECT_DIR: repoRoot },
  });
}

describe('hook input', () => {
  it('reads the edited file path from Claude Code hook JSON', () => {
    expect(readHookFilePath('{"tool_name":"Edit","tool_input":{"file_path":"/r/src/a.ts"}}')).toBe('/r/src/a.ts');
    expect(readHookFilePath('{"tool_name":"Bash","tool_input":{"command":"ls"}}')).toBeNull();
    expect(readHookFilePath('not json')).toBeNull();
  });

  it('turns absolute paths into repo-relative ones, Windows paths included', () => {
    expect(toRepoRelative('/home/u/pos/supabase/migrations/0005_x.sql', '/home/u/pos')).toBe('supabase/migrations/0005_x.sql');
    expect(toRepoRelative('C:\\work\\pos\\hp\\src\\domain\\money.ts', 'C:\\work\\pos\\hp')).toBe('src/domain/money.ts');
    expect(toRepoRelative('c:\\Work\\POS\\hp\\src\\domain\\money.ts', 'C:\\work\\pos\\hp')).toBe('src/domain/money.ts');
    expect(toRepoRelative('src/domain/money.ts', '/home/u/pos')).toBe('src/domain/money.ts');
    expect(toRepoRelative('/elsewhere/file.ts', '/home/u/pos')).toBeNull();
    expect(toRepoRelative('/home/u/pos-other/supabase/migrations/0001_a.sql', '/home/u/pos')).toBeNull();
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
});
