import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { newProjectSql } from '../scripts/new-project-sql.ts';

/** That it really sets up a project is tried in `tests/supabase`, on a real one. */
describe('the SQL for a new Supabase project', () => {
  const sql = newProjectSql('.');
  const files = readdirSync('supabase/migrations').filter((file) => !file.endsWith('.rollback.sql')).sort();

  it('has the base tables and every migration once, in order, and no rollback', () => {
    const steps = [...sql.matchAll(/^-- =+ (.+)$/gm)].map(([, file]) => file);
    expect(steps).toEqual(['server/src/main/resources/db/schema.sql', ...files.map((file) => `supabase/migrations/${file}`)]);
    for (const file of files) {
      const own = readFileSync(`supabase/migrations/${file}`, 'utf8').replaceAll('\r\n', '\n');
      expect(sql.split(own), file).toHaveLength(2);
    }
  });

  it('records each one in the migration history, with its SQL, as the Supabase CLI does', () => {
    expect(sql).toContain('(version text primary key, statements text[], name text)');
    const recorded = [...sql.matchAll(/^\('(\d{4})', '(\w+)', \$file_\1\$/gm)];
    expect(recorded.map(([, version, name]) => `${version}_${name}.sql`)).toEqual(['0000_baseline_schema.sql', ...files]);
  });

  it('is one statement, so it is done as a whole or not at all, and looks first whether the project is empty', () => {
    const [before, , after, ...more] = sql.split('$new_project$');
    expect(before!.replace(/^--.*\n/gm, '')).toBe('do ');
    expect([after, more]).toEqual([';\n', []]);
    expect(sql.indexOf('already has tables')).toBeLessThan(sql.search(/^create /im));
  });

  it('fits into the SQL Editor, which takes about 1 MB', () => {
    expect(Buffer.byteLength(sql)).toBeLessThan(900_000);
  });
});
