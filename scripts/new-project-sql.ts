import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Everything a new, empty Supabase project needs, as one file: the base tables, then every
 * migration in order, each with its row in the migration history. The SQL Editor runs it as a
 * whole or not at all. How to use it is in SETUP.md §6.
 *
 * Usage: npm run supabase:new-project [-- <file>]
 */
const BASE = 'server/src/main/resources/db/schema.sql';
const MIGRATIONS = 'supabase/migrations';

const TOP = `-- The base tables and every migration, for a new, empty Supabase project.
-- Made by "npm run supabase:new-project". Run all of it at once: it does everything or nothing.

do $empty$
begin
  if exists (select 1 from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v')) then
    raise exception 'this project already has tables, and this file is only for an empty one: nothing was changed';
  end if;
end;
$empty$;

create schema if not exists supabase_migrations;
create table if not exists supabase_migrations.schema_migrations (
  version         text primary key,
  statements      jsonb,
  name            text not null,
  statements_hash text,
  executed_at     timestamp not null default clock_timestamp()
);
`;

export function newProjectSql(root: string): string {
  const step = (file: string, version: string, name: string) => [
    `-- ==================== ${file}`,
    readFileSync(join(root, file), 'utf8').replaceAll('\r\n', '\n'),
    `insert into supabase_migrations.schema_migrations (version, name) values ('${version}', '${name}');\n`,
  ].join('\n');
  const migrations = readdirSync(join(root, MIGRATIONS)).sort()
    .map((file) => /^(\d{4})_(\w+)\.sql$/.exec(file)).filter((match) => match !== null)
    .map(([file, version, name]) => step(`${MIGRATIONS}/${file}`, version!, name!));
  return [TOP, step(BASE, '0000', 'baseline_schema'), ...migrations].join('\n');
}

if (import.meta.main) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const out = resolve(process.argv[2] ?? join(root, 'supabase/.temp/new-project.sql'));
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, newProjectSql(root), 'utf8');
  console.log(`Written to ${out}`);
  console.log('Paste all of it into the SQL Editor of a new, EMPTY project and run it once (SETUP.md §6).');
}
