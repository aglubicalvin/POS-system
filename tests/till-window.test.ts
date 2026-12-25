import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * till-window.ps1 makes the shortcut each till PC opens the till with. The till
 * must still be paired after a restart, and a till keeps its pairing in the
 * browser's own storage: a kiosk, private or guest window empties that every
 * time it closes, and the shop would need an admin PIN on every till every day.
 *
 * That storage must keep the pairing and nothing else. In a real window, Edge
 * offered to save the admin's PIN, and signed the till in to the Microsoft
 * account of whoever was signed in to Windows.
 */
const SCRIPT = fileURLToPath(new URL('../scripts/windows/till-window.ps1', import.meta.url));
const GUIDE = fileURLToPath(new URL('../docs/install-windows.md', import.meta.url));
const SERVER = 'http://192.168.1.20:8787';

function powershell(): string | undefined {
  for (const exe of ['pwsh', 'powershell']) {
    if (spawnSync(exe, ['-NoProfile', '-Command', '1'], { encoding: 'utf8' }).status === 0) return exe;
  }
  return undefined;
}
const shell = powershell();
const onWindows = process.platform === 'win32' && shell !== undefined;

/** Run one of the script's own functions, without running the script. */
function callFunction(name: string, call: string): string {
  const command = [
    '$e = $null; $t = $null',
    `$ast = [System.Management.Automation.Language.Parser]::ParseFile('${SCRIPT.replace(/'/g, "''")}', [ref]$t, [ref]$e)`,
    `$fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq '${name}' }, $true)`,
    "if (-not $fn) { 'missing'; exit }",
    '. ([scriptblock]::Create($fn.Extent.Text))',
    call,
  ].join('; ');
  return spawnSync(shell!, ['-NoProfile', '-Command', command], { encoding: 'utf8' }).stdout.trim();
}

function run(args: string[]): { status: number | null; output: string } {
  const result = spawnSync(shell!, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, ...args], { encoding: 'utf8' });
  // Windows PowerShell wraps its error text at the console width.
  return { status: result.status, output: `${result.stdout}\n${result.stderr}`.replace(/\s+/g, ' ') };
}

describe('scripts/windows/till-window.ps1', () => {
  it('is plain ASCII, so Windows PowerShell 5.1 reads it right', () => {
    expect([...readFileSync(SCRIPT)].filter((byte) => byte > 127)).toEqual([]);
  });

  it.skipIf(!shell)('parses with no errors', () => {
    const command = `$e = $null; $t = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${SCRIPT.replace(/'/g, "''")}', [ref]$t, [ref]$e); $e.Count`;
    expect(spawnSync(shell!, ['-NoProfile', '-Command', command], { encoding: 'utf8' }).stdout.trim()).toBe('0');
  });

  it.skipIf(!shell)('opens the till full screen in a normal window with its own profile, never kiosk or private', () => {
    const profile = 'C:\\Users\\Till One\\AppData\\Local\\BusinessStore\\till-window';
    const line = callFunction('Get-EdgeArguments', `Get-EdgeArguments '${SERVER}/' '${profile}'`);
    expect(line).toBe(
      `--app="${SERVER}/" --start-fullscreen --user-data-dir="${profile}" ` +
        '--no-first-run --no-default-browser-check --hide-crash-restore-bubble --disable-sync',
    );
  });

  it.skipIf(!shell)('-Look puts the old or the new look in the address, and takes nothing else', () => {
    // PowerShell takes OLD for old, the till's page does not.
    for (const [look, address] of [['old', '?ui=old'], ['new', '?ui=new'], ['OLD', '?ui=old']]) {
      const line = callFunction('Get-EdgeArguments', `Get-EdgeArguments '${SERVER}/' 'C:\\till' '${look}'`);
      expect(line).toContain(`--app="${SERVER}/${address}" --start-fullscreen`);
    }
    const refused = run(['-Server', SERVER, '-Look', 'red', '-WhatIf']);
    expect(refused.output).toContain("'Look'");
    expect(refused.status).not.toBe(0);
  }, 60_000);

  it.skipIf(!onWindows)('-Look reaches the shortcuts', () => {
    const planned = run(['-Server', SERVER, '-Look', 'old', '-WhatIf']);
    expect(planned.status).toBe(0);
    expect(planned.output).toContain(`--app="${SERVER}/?ui=old" --start-fullscreen`);
  }, 60_000);

  it.skipIf(!shell)('its profile never saves a PIN or a form entry, and never signs in to a Microsoft account', () => {
    expect(JSON.parse(callFunction('Get-ProfilePreferences', 'Get-ProfilePreferences'))).toEqual({
      credentials_enable_service: false,
      autofill: { profile_enabled: false },
      signin: { allowed_on_next_startup: false },
    });
  });

  it.skipIf(!shell).each([
    ['no http://', '192.168.1.20:8787'],
    ['a page of the till', `${SERVER}/office`],
    ['another option smuggled in', `${SERVER} --inprivate`],
    ['a quote', `${SERVER}" --kiosk "`],
    ['a file', 'file:///C:/till.html'],
  ])('refuses an address with %s', (_what, address) => {
    const refused = run(['-Server', address, '-WhatIf']);
    expect(refused.output).toContain('Give the address the installer printed');
    expect(refused.status).not.toBe(0);
  }, 30_000);

  it.skipIf(!onWindows)('-WhatIf names the desktop and the sign-in shortcut, and makes neither', () => {
    const folders = spawnSync(shell!, ['-NoProfile', '-Command', "[Environment]::GetFolderPath('Desktop'); [Environment]::GetFolderPath('Startup')"], { encoding: 'utf8' });
    const shortcuts = folders.stdout.trim().split(/\r?\n/).map((folder) => `${folder}\\Business Store Till.lnk`);
    const before = shortcuts.map((path) => existsSync(path));

    const planned = run(['-Server', SERVER, '-WhatIf']);
    expect(planned.status).toBe(0);
    for (const path of shortcuts) expect(planned.output).toContain(path);
    expect(planned.output).toContain(`--app="${SERVER}/" --start-fullscreen`);
    expect(planned.output).toContain('BusinessStore\\till-window\\Default\\Preferences');
    expect(planned.output).not.toContain('Done');

    expect(run(['-Remove', '-WhatIf']).status).toBe(0);
    expect(shortcuts.map((path) => existsSync(path))).toEqual(before);
  }, 60_000);

  it('the install guide tells the shop to run it on every till PC', () => {
    const guide = readFileSync(GUIDE, 'utf8');
    expect(guide).toContain('scripts\\windows\\till-window.ps1 -Server http://127.0.0.1:8787');
    expect(guide).toMatch(/till-window\.ps1 -Server http:\/\/192\.168\.1\.20:8787/);
    expect(guide).toMatch(/till-window\.ps1 -Remove/);
    expect(guide).toContain('-Look old');
  });
});
