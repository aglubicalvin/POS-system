import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

// The checker resolves `semver` from its own tree, and fixtures must never be
// written outside the project, so every fixture is created (and removed) here.
const adminMobileRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const checkerSource = join(adminMobileRoot, 'scripts', 'check-expo-compat.mjs');
const generatorSource = join(adminMobileRoot, 'scripts', 'generate-expo-baseline.mjs');
const rulesSource = join(adminMobileRoot, 'scripts', 'expo-compat-rules.mjs');

type Installed = Record<string, string | null>;

interface FixtureOptions {
  declared?: Record<string, string>;
  packages?: Record<string, unknown>;
  excluded?: Record<string, unknown>;
  matrix?: Record<string, unknown>;
  installed?: Installed;
  expoVersion?: string;
  baselineExpo?: string;
  rawBaseline?: string;
  rawMatrix?: string;
  matrixMissing?: boolean;
  expoMissing?: boolean;
  extraBaseline?: Record<string, unknown>;
}

// Fixture packages must not shadow modules the checker itself imports, so the
// "excluded package" under test is `typescript`, not `semver`.
const DEFAULT_DECLARED: Record<string, string> = {
  expo: '~58.0.26',
  'expo-router': '~58.0.32',
  typescript: '~6.0.3',
};

// The checker requires the exact approved explanation from
// NOT_IN_SDK_MATRIX_REASONS (scripts/expo-compat-rules.mjs), as the generator does.
const APPROVED_REASONS = {
  expo: 'The Expo SDK package itself. Its installed version is the anchor of this baseline (the `expo` field above), so it is not a matrix entry.',
  typescript: 'Compiler tooling. Not versioned by the Expo SDK.',
  vitest: 'Unit-test runner. Not versioned by the Expo SDK.',
} as const;

const DEFAULT_EXCLUDED: Record<string, { range: string; reason: string }> = {
  expo: { range: '~58.0.26', reason: APPROVED_REASONS.expo },
  typescript: { range: '~6.0.3', reason: APPROVED_REASONS.typescript },
};

const DEFAULT_INSTALLED: Installed = {
  expo: '58.0.26',
  'expo-router': '58.0.32',
  typescript: '6.0.3',
};

const DEFAULT_MATRIX: Record<string, string> = { 'expo-router': '~58.0.32' };

function writeJson(file: string, value: unknown): void {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function createFixture(options: FixtureOptions): { root: string; script: string } {
  const expoVersion = options.expoVersion ?? '58.0.26';
  const matrix = options.matrix ?? DEFAULT_MATRIX;
  const packages = options.packages ?? matrix;
  const excluded = options.excluded ?? DEFAULT_EXCLUDED;
  const installed = options.installed ?? DEFAULT_INSTALLED;
  const root = mkdtempSync(join(adminMobileRoot, '.compat-fixture-'));

  mkdirSync(join(root, 'scripts'), { recursive: true });
  // Copy the committed checker and its shared rules unchanged: the fixture
  // exercises the real files.
  cpSync(checkerSource, join(root, 'scripts', 'check-expo-compat.mjs'));
  cpSync(rulesSource, join(root, 'scripts', 'expo-compat-rules.mjs'));

  writeJson(join(root, 'package.json'), {
    name: 'expo-compat-fixture',
    version: '1.0.0',
    dependencies: options.declared ?? DEFAULT_DECLARED,
  });

  const baseline =
    options.rawBaseline ??
    `${JSON.stringify(
      {
        description: 'fixture baseline',
        expo: options.baselineExpo ?? expoVersion,
        sdkVersion: '58.0.0',
        source: 'node_modules/expo/bundledNativeModules.json',
        packages,
        notInSdkMatrix: excluded,
        ...(options.extraBaseline ?? {}),
      },
      null,
      2,
    )}\n`;
  writeFileSync(join(root, 'expo-compat-baseline.json'), baseline, 'utf8');

  if (!options.expoMissing) {
    mkdirSync(join(root, 'node_modules', 'expo'), { recursive: true });
    writeJson(join(root, 'node_modules', 'expo', 'package.json'), { name: 'expo', version: expoVersion });
    if (!options.matrixMissing) {
      if (options.rawMatrix !== undefined) {
        writeFileSync(join(root, 'node_modules', 'expo', 'bundledNativeModules.json'), options.rawMatrix, 'utf8');
      } else {
        writeJson(join(root, 'node_modules', 'expo', 'bundledNativeModules.json'), matrix);
      }
    }
  }

  // package-lock.json records the same installed tree as node_modules.
  const lockPackages: Record<string, unknown> = { '': { name: 'expo-compat-fixture', version: '1.0.0' } };
  for (const [name, version] of Object.entries(installed)) {
    if (version === null) {
      continue; // declared but deliberately not installed
    }
    mkdirSync(join(root, 'node_modules', name), { recursive: true });
    writeJson(join(root, 'node_modules', name, 'package.json'), { name, version });
    lockPackages[`node_modules/${name}`] = { version };
  }
  writeJson(join(root, 'package-lock.json'), { name: 'expo-compat-fixture', lockfileVersion: 3, packages: lockPackages });

  return { root, script: join(root, 'scripts', 'check-expo-compat.mjs') };
}

function runChecker(script: string, cwd: string): { status: number | null; output: string } {
  const result = spawnSync(process.execPath, [script], { cwd, encoding: 'utf8' });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

function expectFailure(result: { status: number | null; output: string }, fragment: string): void {
  expect(result.status).toBe(1);
  expect(result.output).toContain('FAILED: Expo SDK compatibility check');
  expect(result.output).toContain(fragment);
}

describe('check-expo-compat: packages outside the SDK matrix', () => {
  let fixtureRoot: string | null = null;

  afterEach(() => {
    if (fixtureRoot) {
      rmSync(fixtureRoot, { recursive: true, force: true });
      fixtureRoot = null;
    }
  });

  function fixture(options: Partial<FixtureOptions> = {}) {
    const created = createFixture({ ...options });
    fixtureRoot = created.root;
    return created;
  }

  it('accepts a semver declaration for an explicitly excluded package', () => {
    const { script, root } = fixture();
    const result = runChecker(script, root);

    expect(result.status).toBe(0);
    expect(result.output).toContain('OK: Expo SDK compatibility');
  });

  it('fails closed on a non-semver dependency specification', () => {
    const { script, root } = fixture({
      declared: { ...DEFAULT_DECLARED, typescript: 'file:../shared-typescript' },
      excluded: {
        ...DEFAULT_EXCLUDED,
        typescript: { range: 'file:../shared-typescript', reason: 'fixture: local path dependency' },
      },
    });
    const result = runChecker(script, root);

    expectFailure(result, '"typescript": package.json declares "file:../shared-typescript"');
    expect(result.output).toContain('which is not a semver range');
    expect(result.output).not.toContain('OK: Expo SDK compatibility');
  });

  it('fails closed on a git specifier for an excluded package', () => {
    const { script, root } = fixture({
      declared: { ...DEFAULT_DECLARED, typescript: 'git+https://example.invalid/typescript.git' },
      excluded: {
        ...DEFAULT_EXCLUDED,
        typescript: { range: 'git+https://example.invalid/typescript.git', reason: 'fixture: git dependency' },
      },
    });
    const result = runChecker(script, root);

    expectFailure(result, 'is not a semver range');
  });

  it('reports a declared but missing installed package', () => {
    const { script, root } = fixture({
      installed: { ...DEFAULT_INSTALLED, 'expo-router': null },
    });
    const result = runChecker(script, root);

    expectFailure(result, '"expo-router": declared in package.json but not installed');
    expect(result.output).toContain('missing required package');
  });

  it('fails when the installed version metadata is not a valid version', () => {
    const { script, root } = fixture({
      installed: { ...DEFAULT_INSTALLED, typescript: 'banana' },
    });
    const result = runChecker(script, root);

    expectFailure(result, 'has an invalid version "banana"');
  });

  it('still accepts the committed baseline and its documented exclusions', () => {
    const realScript = join(adminMobileRoot, 'scripts', 'check-expo-compat.mjs');
    const result = runChecker(realScript, adminMobileRoot);

    expect(result.status).toBe(0);
    expect(result.output).toContain('OK: Expo SDK compatibility - expo 58.0.26 (SDK 58.0.0)');
    expect(result.output).toContain('7 packages outside the SDK matrix are explicitly recorded.');
  });

  // ---- P1-1: matrix reclassification ----

  it('rejects a package that exists in the installed SDK matrix when it is classified as excluded', () => {
    const { script, root } = fixture({
      matrix: { 'expo-secure-store': '~58.0.3' },
      packages: {},
      declared: { 'expo-secure-store': '~58.0.3' },
      excluded: {
        'expo-secure-store': { range: '~58.0.3', reason: 'Moved out of the matrix deliberately.' },
      },
      installed: { 'expo-secure-store': '58.0.3' },
    });
    const result = runChecker(script, root);

    expectFailure(result, '"expo-secure-store" is present in the installed Expo SDK matrix');
  });

  it('rejects an excluded package installed at an SDK-incompatible version', () => {
    const { script, root } = fixture({
      matrix: { 'expo-secure-store': '~58.0.3' },
      packages: {},
      declared: { 'expo-secure-store': '58.0.0' },
      excluded: {
        'expo-secure-store': { range: '58.0.0', reason: 'Excluded at an SDK-incompatible version.' },
      },
      installed: { 'expo-secure-store': '58.0.0' },
    });
    const result = runChecker(script, root);

    expectFailure(result, 'cannot be classified as notInSdkMatrix');
  });

  it('rejects a baseline that excludes every dependency when one belongs in the matrix', () => {
    const { script, root } = fixture({
      matrix: { 'expo-router': '~58.0.32' },
      packages: {},
      declared: { 'expo-router': '~58.0.32' },
      excluded: { 'expo-router': { range: '~58.0.32', reason: 'Wrongly excluded matrix package.' } },
      installed: { 'expo-router': '58.0.32' },
    });
    const result = runChecker(script, root);

    expectFailure(result, '"expo-router" is present in the installed Expo SDK matrix');
  });

  // ---- P2-1: exclusion justification ----

  it('rejects an exclusion with no reason', () => {
    const { script, root } = fixture({
      excluded: { typescript: { range: '~6.0.3' } },
    });
    const result = runChecker(script, root);

    expectFailure(result, '.reason must be a string');
  });

  it('rejects an empty exclusion reason', () => {
    const { script, root } = fixture({
      excluded: { typescript: { range: '~6.0.3', reason: '' } },
    });
    const result = runChecker(script, root);

    expectFailure(result, 'must not be empty');
  });

  it('rejects a whitespace-only exclusion reason', () => {
    const { script, root } = fixture({
      excluded: { typescript: { range: '~6.0.3', reason: '   \t  ' } },
    });
    const result = runChecker(script, root);

    expectFailure(result, 'must not be empty');
  });

  it('rejects a too-short exclusion reason', () => {
    const { script, root } = fixture({
      excluded: { typescript: { range: '~6.0.3', reason: 'n/a' } },
    });
    const result = runChecker(script, root);

    expectFailure(result, 'at least 10 characters');
  });

  it('rejects the generic automatically generated explanation', () => {
    const { script, root } = fixture({
      excluded: {
        typescript: { range: '~6.0.3', reason: 'Not versioned by the Expo SDK native-module matrix.' },
      },
    });
    const result = runChecker(script, root);

    expectFailure(result, 'generic fallback');
  });

  // ---- P2-2: duplicate keys and duplicate classification ----

  it('rejects duplicate keys inside notInSdkMatrix', () => {
    const { script, root } = fixture({
      rawBaseline: `{
  "description": "fixture", "expo": "58.0.26", "sdkVersion": "58.0.0", "source": "x",
  "packages": {},
  "notInSdkMatrix": {
    "typescript": { "range": "~6.0.3", "reason": "Compiler tooling, not versioned by the SDK." },
    "typescript": { "range": "~6.0.3", "reason": "Duplicate entry that must be rejected." }
  }
}`,
    });
    const result = runChecker(script, root);

    expectFailure(result, 'duplicate key "typescript" at $.notInSdkMatrix');
  });

  it('rejects duplicate keys inside packages', () => {
    const { script, root } = fixture({
      rawBaseline: `{
  "description": "fixture", "expo": "58.0.26", "sdkVersion": "58.0.0", "source": "x",
  "packages": {
    "expo-router": "~58.0.32",
    "expo-router": "~58.0.32"
  },
  "notInSdkMatrix": {}
}`,
      declared: { 'expo-router': '~58.0.32' },
      matrix: { 'expo-router': '~58.0.32' },
      installed: { 'expo-router': '58.0.32' },
    });
    const result = runChecker(script, root);

    expectFailure(result, 'duplicate key "expo-router" at $.packages');
  });

  it('rejects a package classified in both sections', () => {
    const { script, root } = fixture({
      matrix: { 'expo-secure-store': '~58.0.3' },
      packages: { 'expo-secure-store': '~58.0.3' },
      declared: { 'expo-secure-store': '~58.0.3' },
      excluded: {
        'expo-secure-store': { range: '~58.0.3', reason: 'Also recorded as an exclusion.' },
      },
      installed: { 'expo-secure-store': '58.0.3' },
    });
    const result = runChecker(script, root);

    expectFailure(result, 'classified in both packages and notInSdkMatrix');
  });

  // ---- P3: malformed matrix input ----

  it('rejects a null SDK matrix', () => {
    const { script, root } = fixture({
      rawMatrix: 'null',
      declared: { 'expo-router': '~58.0.30' },
      packages: { 'expo-router': '~58.0.30' },
      excluded: {},
      installed: { 'expo-router': '58.0.30' },
    });
    const result = runChecker(script, root);

    expectFailure(result, 'must be a JSON object of package name to version range');
  });

  it.each([
    ['array', '[]'],
    ['string', '"not-an-object"'],
    ['number', '42'],
  ])('rejects an invalid %s SDK matrix', (_label, rawMatrix) => {
    const { script, root } = fixture({
      rawMatrix,
      excluded: { typescript: { range: '~6.0.3', reason: 'Compiler tooling, not versioned by the SDK.' } },
    });
    const result = runChecker(script, root);

    expectFailure(result, 'must be a JSON object of package name to version range');
  });

  it('rejects a missing SDK matrix file', () => {
    const { script, root } = fixture({ matrixMissing: true });
    const result = runChecker(script, root);

    expectFailure(result, 'is missing');
  });

  it('rejects a missing installed expo package.json', () => {
    const { script, root } = fixture({ expoMissing: true });
    const result = runChecker(script, root);

    expectFailure(result, 'is missing');
  });

  it('rejects an invalid range in the SDK matrix', () => {
    const { script, root } = fixture({
      matrix: { 'expo-router': 'not-a-range' },
      packages: { 'expo-router': 'not-a-range' },
      declared: { 'expo-router': '~58.0.32' },
      excluded: {},
      installed: { 'expo-router': '58.0.32' },
    });
    const result = runChecker(script, root);

    expectFailure(result, 'has an invalid version range');
  });

  // ---- schema and general fail-closed behaviour ----

  it('rejects unexpected top-level baseline properties', () => {
    const { script, root } = fixture({ extraBaseline: { smuggled: { evil: true } } });
    const result = runChecker(script, root);

    expectFailure(result, 'unexpected top-level property "smuggled"');
  });

  it('rejects unexpected exclusion-entry properties', () => {
    const { script, root } = fixture({
      excluded: {
        typescript: { range: '~6.0.3', reason: 'Compiler tooling, not versioned by the SDK.', bypass: true },
      },
    });
    const result = runChecker(script, root);

    expectFailure(result, 'unexpected property "bypass"');
  });

  it('rejects malformed baseline JSON', () => {
    const { script, root } = fixture({ rawBaseline: '{ this is not json' });
    const result = runChecker(script, root);

    expectFailure(result, 'is not valid JSON');
  });

  it('rejects a baseline that is not an object', () => {
    const { script, root } = fixture({ rawBaseline: '[]' });
    const result = runChecker(script, root);

    expectFailure(result, 'expected a JSON object');
  });

  it('rejects a missing required baseline property', () => {
    const { script, root } = fixture({
      rawBaseline: `{
  "description": "fixture", "expo": "58.0.26", "sdkVersion": "58.0.0", "source": "x",
  "packages": {}
}`,
    });
    const result = runChecker(script, root);

    expectFailure(result, 'missing required property "notInSdkMatrix"');
  });

  it('rejects a baseline package range that is not a string', () => {
    const { script, root } = fixture({
      packages: { 'expo-router': 58 },
      matrix: { 'expo-router': '~58.0.32' },
      declared: { 'expo-router': '~58.0.32' },
      excluded: {},
      installed: { 'expo-router': '58.0.32' },
    });
    const result = runChecker(script, root);

    expectFailure(result, 'must be a non-empty SDK range string');
  });

  it('rejects a non-object exclusion entry', () => {
    const { script, root } = fixture({ excluded: { typescript: '~6.0.3' } });
    const result = runChecker(script, root);

    expectFailure(result, 'must be an object');
  });

  it('rejects a non-string exclusion range', () => {
    const { script, root } = fixture({
      excluded: { typescript: { range: 6, reason: 'Compiler tooling, not versioned by the SDK.' } },
    });
    const result = runChecker(script, root);

    expectFailure(result, '.range must be a non-empty string');
  });

  it('rejects a declared package that the baseline does not cover', () => {
    const { script, root } = fixture({
      declared: { 'expo-router': '~58.0.32', 'left-pad': '^1.0.0' },
      matrix: { 'expo-router': '~58.0.32' },
      packages: { 'expo-router': '~58.0.32' },
      excluded: {},
      installed: { 'expo-router': '58.0.32', 'left-pad': '1.3.0' },
    });
    const result = runChecker(script, root);

    expectFailure(result, '"left-pad" is declared in package.json but the baseline does not cover it');
  });

  it('rejects an invalid declared semver range', () => {
    const { script, root } = fixture({
      declared: { 'expo-router': 'banana' },
      matrix: { 'expo-router': '~58.0.32' },
      packages: { 'expo-router': '~58.0.32' },
      excluded: {},
      installed: { 'expo-router': '58.0.32' },
    });
    const result = runChecker(script, root);

    expectFailure(result, 'is not a valid semver range');
  });

  it('accepts a baseline where every declared package is genuinely outside the matrix', () => {
    const { script, root } = fixture({
      matrix: {},
      packages: {},
      declared: { typescript: '~6.0.3', vitest: '^5.0.3' },
      excluded: {
        typescript: { range: '~6.0.3', reason: APPROVED_REASONS.typescript },
        vitest: { range: '^5.0.3', reason: APPROVED_REASONS.vitest },
      },
      installed: { typescript: '6.0.3', vitest: '5.0.5' },
    });
    const result = runChecker(script, root);

    expect(result.status).toBe(0);
    expect(result.output).toContain('2 packages outside the SDK matrix are explicitly recorded.');
  });
});

describe('generate-expo-baseline', () => {
  let fixtureRoot: string | null = null;

  afterEach(() => {
    if (fixtureRoot) {
      rmSync(fixtureRoot, { recursive: true, force: true });
      fixtureRoot = null;
    }
  });

  function generatorFixture(declared: Record<string, string>): { root: string; script: string } {
    const root = mkdtempSync(join(adminMobileRoot, '.compat-gen-'));
    fixtureRoot = root;
    mkdirSync(join(root, 'scripts'), { recursive: true });
    cpSync(generatorSource, join(root, 'scripts', 'generate-expo-baseline.mjs'));
    cpSync(rulesSource, join(root, 'scripts', 'expo-compat-rules.mjs'));
    writeJson(join(root, 'package.json'), {
      name: 'expo-baseline-fixture',
      version: '1.0.0',
      dependencies: declared,
    });
    mkdirSync(join(root, 'node_modules', 'expo'), { recursive: true });
    writeJson(join(root, 'node_modules', 'expo', 'package.json'), { name: 'expo', version: '58.0.26' });
    writeJson(join(root, 'node_modules', 'expo', 'bundledNativeModules.json'), { 'expo-router': '~58.0.32' });
    writeJson(join(root, 'package-lock.json'), {
      name: 'expo-baseline-fixture',
      lockfileVersion: 3,
      packages: { '': { name: 'expo-baseline-fixture', version: '1.0.0' }, 'node_modules/expo-router': { version: '58.0.32' } },
    });
    return { root, script: join(root, 'scripts', 'generate-expo-baseline.mjs') };
  }

  function runGenerator(script: string, cwd: string): { status: number | null; output: string } {
    const result = spawnSync(process.execPath, [script], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, CI: '' },
    });
    return { status: result.status, output: `${result.stdout}${result.stderr}` };
  }

  it('fails when a declared package has no approved explanation', () => {
    const { root, script } = generatorFixture({
      expo: '~58.0.26',
      'expo-router': '~58.0.32',
      'left-pad': '^1.0.0',
    });
    const result = runGenerator(script, root);

    expect(result.status).toBe(1);
    expect(result.output).toContain('no approved explanation for: left-pad');
  });

  it('writes the approved reason and is byte-identical across runs', () => {
    const { root, script } = generatorFixture({
      expo: '~58.0.26',
      'expo-router': '~58.0.32',
      typescript: '~6.0.3',
    });
    const first = runGenerator(script, root);
    expect(first.status).toBe(0);

    const baselinePath = join(root, 'expo-compat-baseline.json');
    const firstBytes = readFileSync(baselinePath, 'utf8');

    const second = runGenerator(script, root);
    expect(second.status).toBe(0);
    const secondBytes = readFileSync(baselinePath, 'utf8');

    expect(secondBytes).toBe(firstBytes);
    const parsed = JSON.parse(secondBytes) as {
      packages: Record<string, string>;
      notInSdkMatrix: Record<string, { range: string; reason: string }>;
    };
    expect(parsed.packages['expo-router']).toBe('~58.0.32');
    expect(parsed.notInSdkMatrix.typescript.reason).toContain('Compiler tooling');
  });
});
