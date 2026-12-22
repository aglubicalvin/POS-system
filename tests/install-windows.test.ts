import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The Windows installer can only really run on a shop PC as an administrator
 * (docs/install-windows.md lists those checks). Here: it parses, it is plain
 * ASCII (Windows PowerShell 5.1 misreads UTF-8 without a BOM), and it keeps
 * the promises the doc makes about what it installs.
 */
const SCRIPT = fileURLToPath(new URL('../scripts/windows/install-till.ps1', import.meta.url));
const text = readFileSync(SCRIPT, 'utf8');

function powershell(): string | undefined {
  for (const exe of ['pwsh', 'powershell']) {
    if (spawnSync(exe, ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], { encoding: 'utf8' }).status === 0) return exe;
  }
  return undefined;
}
const shell = powershell();

describe('scripts/windows/install-till.ps1', () => {
  it('is plain ASCII', () => {
    expect([...readFileSync(SCRIPT)].filter((byte) => byte > 127)).toEqual([]);
  });

  it.skipIf(!shell)('parses with no errors', () => {
    const result = spawnSync(
      shell!,
      [
        '-NoProfile',
        '-Command',
        `$e = $null; $t = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${SCRIPT.replace(/'/g, "''")}', [ref]$t, [ref]$e); $e.Count`,
      ],
      { encoding: 'utf8' },
    );
    expect(result.stdout.trim()).toBe('0');
  });

  it('pins WinSW by version and SHA-256, and refuses a mismatch', () => {
    expect(text).toContain("'https://github.com/winsw/winsw/releases/download/v2.15.0/WinSW-x64.exe'");
    expect(text).toMatch(/\$WinSwSha256 = '[0-9A-F]{64}'/);
    expect(text).toMatch(/if \(\$hash -ne \$WinSwSha256\)/);
  });

  it('runs node directly as its own virtual account, restarting on failure', () => {
    expect(text).toContain('<executable>$node</executable>');
    expect(text).not.toMatch(/<executable>[^<]*npm/);
    expect(text).toContain('$ServiceAccount = "NT SERVICE\\$ServiceName"');
    expect(text).toContain('<onfailure action="restart" delay="10 sec"/>');
    expect(text).toContain('<startmode>Automatic</startmode>');
  });

  it('opens the till port on the Private profile, to the local subnet only', () => {
    expect(text).toMatch(/New-NetFirewallRule[^\n]*-Direction Inbound -Action Allow -Protocol TCP -LocalPort \$Port/);
    expect(text).toMatch(/-Profile Private -RemoteAddress LocalSubnet/);
    expect(text).not.toMatch(/-Profile (Any|Public|Domain)/);
  });
});

describe('scripts/windows/install-till.ps1 service privileges (review 6384130658)', () => {
  it('keeps only SeChangeNotifyPrivilege, so the service is never elevated', () => {
    expect(text).toMatch(/<requiredPrivileges>\s*<privilege>SeChangeNotifyPrivilege<\/privilege>\s*<\/requiredPrivileges>/);
  });
});

/**
 * Re-running the installer on a PC where the till already runs (after changing
 * the shop network or backup folder, or after an update) must restart the
 * service: Start-Service does nothing to a running service, which would keep
 * the old settings. The decision is a small function, run here on its own.
 */
describe('scripts/windows/install-till.ps1 restarts a running till', () => {
  function startAction(status: string | null): string {
    const fake = status === null ? '$null' : `([pscustomobject]@{ Status = '${status}' })`;
    const command = [
      `$e = $null; $t = $null`,
      `$ast = [System.Management.Automation.Language.Parser]::ParseFile('${SCRIPT.replace(/'/g, "''")}', [ref]$t, [ref]$e)`,
      `$fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Get-ServiceStartAction' }, $true)`,
      `if (-not $fn) { 'missing'; exit }`,
      `. ([scriptblock]::Create($fn.Extent.Text))`,
      `Get-ServiceStartAction ${fake}`,
    ].join('; ');
    return spawnSync(shell!, ['-NoProfile', '-Command', command], { encoding: 'utf8' }).stdout.trim();
  }

  it.skipIf(!shell)('restarts a running service, starts a stopped or new one', () => {
    expect(startAction('Running')).toBe('Restart');
    expect(startAction('Stopped')).toBe('Start');
    expect(startAction(null)).toBe('Start');
  }, 60_000);

  it('uses that decision when starting the till', () => {
    expect(text).toMatch(/\$startAction = Get-ServiceStartAction \(Get-Service -Name \$ServiceName -ErrorAction SilentlyContinue\)/);
    expect(text).toMatch(/if \(\$startAction -eq 'Restart'\) \{ Restart-Service -Name \$ServiceName \} else \{ Start-Service -Name \$ServiceName \}/);
  });
});
