/**
 * Connects the shop's till server to its Supabase project, so its records get there:
 *
 *   npm run till:connect
 *
 * Asks for the project's address, its publishable key and the shop key that an admin made in
 * the office pages, and tries them. Only if Supabase accepts them are they saved in
 * till.config.json. The shop key is never printed. Restart the till server afterwards.
 */
import { configPath, readConfigFile, readSync, TillConfigError, writeConfigFile, type TillConfig } from '../src/config/till-config.ts';
import { ShopClient } from '../src/sync/shop-client.ts';
import { questions } from './ask.ts';

const path = configPath();
const { ask, close } = questions();
try {
  const config = readConfigFile(path);
  if (!config.db) throw new TillConfigError(`There is no till here yet (${path}): run "npm run till:setup" first.`);
  if (config.sync) console.log('This till server is connected already. New answers replace the old ones.\n');

  const url = await ask('Address of the Supabase project (https://….supabase.co): ');
  const publicKey = await ask('Its publishable key (sb_publishable_…): ');
  const shopKey = await ask('The shop key from the office pages (shop_…, not shown): ', { secret: true });
  if (!url || !publicKey || !shopKey) throw new TillConfigError('All three are needed.');
  const sync = readSync({ url, publicKey, shopKey }, {})!;

  console.log('\nTrying it…');
  await new ShopClient(sync).pull(null, null);
  writeConfigFile(path, { ...config, sync } as TillConfig);
  console.log(`Connected to ${sync.url}, and saved in ${path}.

Now restart the till server, and the shop's records start going there:
  - installed as a Windows service: Restart-Service BusinessStoreTill (in PowerShell as administrator)
  - started by hand: stop it with Ctrl+C, then npm run till`);
} catch (error) {
  console.error(`\n${(error as Error).message}\nNothing was changed.`);
  process.exitCode = 1;
} finally {
  close();
}
