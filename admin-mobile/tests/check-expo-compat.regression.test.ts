import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

// Regression cases for the PR #5 review findings. Unlike the unit tests in
// check-expo-compat.test.ts (small synthetic matrix), every case here starts
// from the REAL project inputs - the committed expo-compat-baseline.json, the
// committed package.json and the SDK matrix installed by `npm ci` - and applies
// exactly one mutation. Each mutation was a silent pass (exit 0) or an
// unguarded path in the checker at 7324084. No network; fixtures are created
// under admin-mobile (so `semver` still resolves) and removed after each case.

const adminMobileRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const scriptsDir = join(adminMobileRoot, 'scripts');
const CHECKER = 'check-expo-compat.mjs';
const GENERATOR = 'generate-expo-baseline.mjs';
const RULES = 'expo-compat-rules.mjs';

const realBaselineText = readFileSync(join(adminMobileRoot, 'expo-compat-baseline.json'), 'utf8').replace(/\r\n/g, '\n');
const realPackageText = readFileSync(join(adminMobileRoot, 'package.json'), 'utf8').replace(/\r\n/g, '\n');
const realMatrixText = readFileSync(join(adminMobileRoot, 'node_modules', 'expo', 'bundledNativeModules.json'), 'utf8');
const realLockText = readFileSync(join(adminMobileRoot, 'package-lock.json'), 'utf8').replace(/\r\n/g, '\n');
const realRulesText = existsSync(join(scriptsDir, RULES)) ? readFileSync(join(scriptsDir, RULES), 'utf8') : null;
const realPackage = JSON.parse(realPackageText) as {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};
const declared: Record<string, string> = { ...realPackage.dependencies, ...realPackage.devDependencies };

interface Baseline {
  packages: Record<string, string>;
  notInSdkMatrix: Record<string, Record<string, unknown>>;
  [key: string]: unknown;
}

function realBaseline(): Baseline {
  return JSON.parse(realBaselineText) as Baseline;
}

interface CaseInputs {
  baseline?: string;
  matrix?: string | null; // null = file missing
  rules?: string;
  packageJson?: string;
}

let fixtureRoot: string | undefined;

function createCase(inputs: CaseInputs = {}): string {
  const root = mkdtempSync(join(adminMobileRoot, '.compat-regression-'));
  fixtureRoot = root;
  mkdirSync(join(root, 'scripts'));
  cpSync(join(scriptsDir, CHECKER), join(root, 'scripts', CHECKER));
  cpSync(join(scriptsDir, GENERATOR), join(root, 'scripts', GENERATOR));
  const rules = inputs.rules ?? realRulesText;
  if (rules !== null) {
    writeFileSync(join(root, 'scripts', RULES), rules, 'utf8');
  }
  writeFileSync(join(root, 'package.json'), inputs.packageJson ?? realPackageText, 'utf8');
  writeFileSync(join(root, 'expo-compat-baseline.json'), inputs.baseline ?? realBaselineText, 'utf8');
  // The scripts also verify the installed tree recorded in package-lock.json.
  writeFileSync(join(root, 'package-lock.json'), realLockText, 'utf8');

  const nodeModules = join(root, 'node_modules');
  for (const name of Object.keys(declared)) {
    if (name === 'semver') {
      // The checker imports semver; a package.json-only stub would shadow it.
      cpSync(join(adminMobileRoot, 'node_modules', 'semver'), join(nodeModules, 'semver'), { recursive: true });
      continue;
    }
    const installed = join(adminMobileRoot, 'node_modules', name, 'package.json');
    if (existsSync(installed)) {
      mkdirSync(join(nodeModules, name), { recursive: true });
      cpSync(installed, join(nodeModules, name, 'package.json'));
    }
  }
  if (inputs.matrix !== null) {
    writeFileSync(join(nodeModules, 'expo', 'bundledNativeModules.json'), inputs.matrix ?? realMatrixText, 'utf8');
  }
  return root;
}

function run(root: string, script: string): { status: number | null; output: string } {
  const env = { ...process.env };
  delete env.CI; // the generator refuses to run in CI
  const result = spawnSync(process.execPath, [join(root, 'scripts', script)], { cwd: root, encoding: 'utf8', env });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

function expectRejected(result: { status: number | null; output: string }, fragment?: string): void {
  expect(result.output).not.toContain('OK: ');
  expect(result.status).toBe(1);
  if (fragment !== undefined) {
    expect(result.output).toContain(fragment);
  }
}

afterEach(() => {
  if (fixtureRoot) {
    rmSync(fixtureRoot, { recursive: true, force: true });
    fixtureRoot = undefined;
  }
});

describe('expo compat regression: control (real inputs, unmodified)', () => {
  it('checker accepts the committed baseline', () => {
    const result = run(createCase(), CHECKER);
    expect(result.status).toBe(0);
    expect(result.output).toContain('OK: Expo SDK compatibility');
  });

  it('generator reproduces the committed baseline exactly', () => {
    const root = createCase();
    const result = run(root, GENERATOR);
    expect(result.status).toBe(0);
    const written = readFileSync(join(root, 'expo-compat-baseline.json'), 'utf8').replace(/\r\n/g, '\n');
    expect(written).toBe(realBaselineText);
  });
});

describe('review finding 1: a package in the SDK matrix cannot be classified as notInSdkMatrix', () => {
  it.each(['expo-secure-store', 'expo-router', 'react-native'])('rejects %s moved to notInSdkMatrix', (name) => {
    const baseline = realBaseline();
    expect(baseline.packages[name]).toBeTypeOf('string');
    delete baseline.packages[name];
    baseline.notInSdkMatrix[name] = {
      range: declared[name],
      reason: 'Moved out of the matrix on purpose to hide a version mismatch.',
    };
    const result = run(createCase({ baseline: JSON.stringify(baseline, null, 2) }), CHECKER);
    expectRejected(result, `"${name}" is present in the installed Expo SDK matrix`);
  });

  it('rejects expo-secure-store listed in both packages and notInSdkMatrix', () => {
    const baseline = realBaseline();
    baseline.notInSdkMatrix['expo-secure-store'] = {
      range: declared['expo-secure-store'],
      reason: 'Duplicated classification probe for secure store.',
    };
    expectRejected(run(createCase({ baseline: JSON.stringify(baseline, null, 2) }), CHECKER));
  });
});

describe('review finding 2: exclusion reasons must be present, specific and non-generic', () => {
  const badReasons: Array<[string, unknown]> = [
    ['missing', undefined],
    ['non-string', 42],
    ['empty', ''],
    ['whitespace-only', '    '],
    ['too short', 'tooling'],
    ['generic fallback', 'Not versioned by the Expo SDK native-module matrix.'],
  ];

  it.each(badReasons)('checker rejects a %s reason', (_label, reason) => {
    const baseline = realBaseline();
    const entry: Record<string, unknown> = { range: baseline.notInSdkMatrix.typescript.range };
    if (reason !== undefined) {
      entry.reason = reason;
    }
    baseline.notInSdkMatrix.typescript = entry;
    expectRejected(run(createCase({ baseline: JSON.stringify(baseline, null, 2) }), CHECKER), 'reason');
  });

  // The generator takes its reasons from NOT_IN_SDK_MATRIX_REASONS in the rules module.
  const typescriptReason = /(^\s*typescript:\s*\n?\s*)'[^']*'/m;
  const generatorCases: Array<[string, (rules: string) => string]> = [
    ['missing', (rules) => rules.replace(/^\s*typescript:\s*\n?\s*'[^']*',?[ \t]*\r?\n/m, '')],
    ['empty', (rules) => rules.replace(typescriptReason, "$1''")],
    ['too short', (rules) => rules.replace(typescriptReason, "$1'tooling'")],
    ['generic fallback', (rules) => rules.replace(typescriptReason, "$1'Not versioned by the Expo SDK native-module matrix.'")],
  ];

  it.each(generatorCases)('generator refuses a %s approved reason', (_label, mutate) => {
    // Without a rules module (7324084) there is nothing to mutate; the generator
    // must still refuse, and that version did not.
    const rules = realRulesText === null ? undefined : mutate(realRulesText);
    if (rules !== undefined) {
      expect(rules).not.toBe(realRulesText);
    }
    expectRejected(run(createCase({ rules }), GENERATOR));
  });
});

describe('review finding 3: duplicate JSON keys are rejected', () => {
  const duplicateBaselines: Array<[string, (text: string) => string]> = [
    ['packages', (t) => t.replace('"packages": {', '"packages": {\n    "expo-secure-store": "~1.0.0",')],
    [
      'notInSdkMatrix',
      (t) =>
        t.replace(
          '"notInSdkMatrix": {',
          '"notInSdkMatrix": {\n    "typescript": { "range": "*", "reason": "Shadowed duplicate entry written first." },',
        ),
    ],
    ['the top level', (t) => t.replace('{', '{\n  "sdkVersion": "57.0.0",')],
    ['an exclusion entry', (t) => t.replace(/("typescript": \{\s*"range": )/, '$1"*", "range": ')],
  ];

  it.each(duplicateBaselines)('checker rejects a duplicate key in baseline %s', (_label, mutate) => {
    const text = mutate(realBaselineText);
    expect(text).not.toBe(realBaselineText);
    expectRejected(run(createCase({ baseline: text }), CHECKER), 'duplicate key');
  });

  const duplicateMatrix = () => realMatrixText.replace('{', '{\n  "expo-secure-store": "~1.0.0",');

  it('checker rejects a duplicate key in the installed SDK matrix', () => {
    expectRejected(run(createCase({ matrix: duplicateMatrix() }), CHECKER), 'duplicate key');
  });

  it('checker rejects a duplicate key in package.json dependencies', () => {
    const packageJson = realPackageText.replace('"dependencies": {', '"dependencies": {\n    "expo-secure-store": "~1.0.0",');
    expect(packageJson).not.toBe(realPackageText);
    expectRejected(run(createCase({ packageJson }), CHECKER), 'duplicate key');
  });

  it('generator rejects a duplicate key in the installed SDK matrix', () => {
    expectRejected(run(createCase({ matrix: duplicateMatrix() }), GENERATOR), 'duplicate key');
  });
});

describe('review finding 4: a null or malformed SDK matrix is rejected', () => {
  const matrices: Array<[string, string]> = [
    ['null', 'null'],
    ['an array', '[]'],
    ['a string', '"x"'],
    ['a number', '5'],
    ['truncated JSON', '{"expo-router": "~58.0.32"'],
    ['an empty file', ''],
    ['a non-string range', '{"expo-router": 5}'],
    ['an empty range', '{"expo-router": ""}'],
    ['an invalid range', '{"expo-router": "not a range!"}'],
  ];

  it.each(matrices)('checker rejects a matrix that is %s', (_label, matrix) => {
    expectRejected(run(createCase({ matrix }), CHECKER));
  });

  it.each(matrices)('generator rejects a matrix that is %s', (_label, matrix) => {
    expectRejected(run(createCase({ matrix }), GENERATOR));
  });

  it('checker rejects a missing matrix file', () => {
    expectRejected(run(createCase({ matrix: null }), CHECKER));
  });
});
