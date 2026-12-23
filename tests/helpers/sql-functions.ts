import { readdirSync, readFileSync } from 'node:fs';

/** One way a database function can be called: its argument names, and which may be left out. */
interface Signature {
  all: string[];
  needed: string[];
}

/**
 * Every function that the migrations make in `public`, so that a stand-in database can
 * refuse a call that the real one would not know. Read from the SQL itself.
 */
export function sqlFunctions(folder = 'supabase/migrations'): Map<string, Signature[]> {
  const found = new Map<string, Signature[]>();
  for (const file of readdirSync(folder).filter((name) => name.endsWith('.sql') && !name.includes('rollback')).sort()) {
    const sql = readFileSync(`${folder}/${file}`, 'utf8').replace(/--[^\n]*/g, '');
    for (const [, name, list] of sql.matchAll(/create\s+(?:or\s+replace\s+)?function\s+public\.(\w+)\s*\(([\s\S]*?)\)\s*returns/gi)) {
      const args = list!.split(/,(?![^(]*\))/).map((arg) => arg.trim()).filter(Boolean);
      const nameOf = (arg: string) => arg.split(/\s+/)[0]!;
      found.set(name!, [...(found.get(name!) ?? []), {
        all: args.map(nameOf),
        needed: args.filter((arg) => !/\sdefault\s/i.test(arg)).map(nameOf),
      }]);
    }
  }
  return found;
}

/** Whether PostgREST would find a function for these named arguments. */
export function canCall(functions: Map<string, Signature[]>, name: string, args: Record<string, unknown>): boolean {
  const given = Object.keys(args);
  return (functions.get(name) ?? []).some(({ all, needed }) => given.every((arg) => all.includes(arg)) && needed.every((arg) => given.includes(arg)));
}
