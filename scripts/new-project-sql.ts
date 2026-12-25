import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Everything a new, empty Supabase project needs, as one file: the base tables, then every
 * migration in order, each with its row in the migration history, as the Supabase CLI keeps it.
 * All of it is one statement, so it is done as a whole or not at all, whatever sends it.
 * How to use it is in SETUP.md §6.
 *
 * Usage: npm run supabase:new-project [-- <file>]
 */
const BASE = 'server/src/main/resources/db/schema.sql';
const MIGRATIONS = 'supabase/migrations';

export function newProjectSql(root: string): string {
  const step = (file: string, version: string, name: string) => {
    const sql = readFileSync(join(root, file), 'utf8').replaceAll('\r\n', '\n');
    return `-- ==================== ${file}\n('${version}', '${name}', $file_${version}$${sql}$file_${version}$)`;
  };
  const migrations = readdirSync(join(root, MIGRATIONS)).sort()
    .map((file) => /^(\d{4})_(\w+)\.sql$/.exec(file)).filter((match) => match !== null)
    .map(([file, version, name]) => step(`${MIGRATIONS}/${file}`, version!, name!));
  return `-- The base tables and every migration, for a new, empty Supabase project.
-- Made by "npm run supabase:new-project". It is one statement: it does everything or nothing.
do $new_project$
declare
  v_file record;
begin
  if exists (select 1 from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v')) then
    raise exception 'this project already has tables, and this file is only for an empty one: nothing was changed';
  end if;
  create schema if not exists supabase_migrations;
  create table if not exists supabase_migrations.schema_migrations (version text primary key, statements text[], name text);
  for v_file in select * from (values
${[step(BASE, '0000', 'baseline_schema'), ...migrations].join(',\n')}
  ) as f (version, name, content) order by version loop
    begin
      execute v_file.content;
    exception when others then
      raise exception '% %: %', v_file.version, v_file.name, sqlerrm;
    end;
    insert into supabase_migrations.schema_migrations (version, name, statements)
    values (v_file.version, v_file.name, array[v_file.content]);
  end loop;
end;
$new_project$;
`;
}

if (import.meta.main) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const out = resolve(process.argv[2] ?? join(root, 'supabase/.temp/new-project.sql'));
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, newProjectSql(root), 'utf8');
  console.log(`Written to ${out}`);
  console.log('Paste all of it into the SQL Editor of a new, EMPTY project and run it once (SETUP.md §6).');
}
