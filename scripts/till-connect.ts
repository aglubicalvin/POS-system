/**
 * Connects the shop's till server to its Supabase project, so its records get there:
 *
 *   npm run till:connect
 *
 * Asks for the project's address, its publishable key and the shop key that an admin made in
 * the office pages, and tries them. Only if Supabase accepts them are they saved in
 * till.config.json. The shop key is never printed. Restart the till server afterwards.
 *
 * A new shop has no key yet, and the office pages open only once the address is known. So the
 * first run can do without a key, and the second one adds it.
 */
import { configPath, readConfigFile, readSync, TillConfigError, writeConfigFile, type TillConfig } from '../src/config/till-config.ts';
import { ShopClient, ShopError } from '../src/sync/shop-client.ts';
import { questions } from './ask.ts';

const path = configPath();
const { ask, close } = questions();
try {
  const config = readConfigFile(path);
  if (!config.db) throw new TillConfigError(`There is no till here yet (${path}): run "npm run till:setup" first.`);
  const before = config.sync;
  if (before) console.log(`This till server belongs to ${before.url}. Press Enter to keep an answer.\n`);

  const url = await ask('Address of the Supabase project (https://….supabase.co): ', { fallback: before?.url ?? '' });
  const publicKey = await ask('Its publishable key (sb_publishable_…): ', { fallback: before?.publicKey ?? '' });
  const typed = await ask('The shop key from the office pages (shop_…, not shown; press Enter if there is none yet): ', { secret: true });
  if (!url || !publicKey) throw new TillConfigError('The address and the publishable key are needed.');
  // A shop key belongs to one project: it is never sent to another.
  const kept = readSync({ url, publicKey }, {})!.url === before?.url ? before.shopKey : undefined;
  const sync = readSync({ url, publicKey, shopKey: typed || kept }, {})!;

  console.log('\nTrying it…');
  await new ShopClient({ ...sync, shopKey: sync.shopKey ?? '' }).pull(null, null).catch((error: unknown) => {
    // Without a key this is the answer to expect: the address and the public key are right.
    if (sync.shopKey || !(error instanceof ShopError && error.unknownShop)) throw error;
  });
  writeConfigFile(path, { ...config, sync } as TillConfig);
  const restart = `  - installed as a Windows service: Restart-Service BusinessStoreTill (in PowerShell as administrator)
  - started by hand: stop it with Ctrl+C, then npm run till`;
  console.log(sync.shopKey
    ? `Connected to ${sync.url}, and saved in ${path}.\n\nNow restart the till server, and the shop's records start going there:\n${restart}`
    : `Saved in ${path}: this till server belongs to ${sync.url}.\n\nNow make the shop key:\n1. Restart the till server:\n${restart}
2. On this PC open http://127.0.0.1:${config.port ?? 8787}/office, sign in as an admin, and make a key under Settings.
3. Run "npm run till:connect" again and give it that key. Until then the shop's records stay on this PC.`);
} catch (error) {
  console.error(`\n${(error as Error).message}\nNothing was changed.`);
  process.exitCode = 1;
} finally {
  close();
}
