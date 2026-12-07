import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

// Regression cases for PR #5 review 6215100151 (B1 and nits N1-N4). Like
// check-expo-compat.regression.test.ts, every case starts from the REAL project
// inputs (committed baseline, package.json, package-lock.json and the SDK
// matrix installed by `npm ci`) and applies one mutation. No network.
// Cases marked "control" must be accepted; they guard against over-rejection.

const adminMobileRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const scriptsDir = join(adminMobileRoot, 'scripts');
const CHECKER = 'check-expo-compat.mjs';
const GENERATOR = 'generate-expo-baseline.mjs';
const RULES = 'expo-compat-rules.mjs';

const normalize = (text: string) => text.replace(/\r\n/g, '\n');
const realBaselineText = normalize(readFileSync(join(adminMobileRoot, 'expo-compat-baseline.json'), 'utf8'));
const realPackageText = normalize(readFileSync(join(adminMobileRoot, 'package.json'), 'utf8'));
const realLockText = normalize(readFileSync(join(adminMobileRoot, 'package-lock.json'), 'utf8'));
const realMatrixText = readFileSync(join(adminMobileRoot, 'node_modules', 'expo', 'bundledNativeModules.json'), 'utf8');
const realRulesText = existsSync(join(scriptsDir, RULES)) ? readFileSync(join(scriptsDir, RULES), 'utf8') : null;
const realMatrix = JSON.parse(realMatrixText) as Record<string, string>;

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const clone = (text: string): Json => JSON.parse(text) as Json;
const pretty = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

// expo-camera is in the SDK 58 matrix (~58.0.14) and is not a dependency of this app.
const CAMERA = 'expo-camera';
const CAMERA_BAD = '58.0.0';
const CAMERA_OK = '58.0.14';

interface CaseInputs {
  baseline?: string;
  packageJson?: string;
  lock?: string | null; // null = lockfile missing
  rules?: string;
  installed?: Record<string, string>; // extra node_modules/<name>/package.json versions
}

let fixtureRoot: string | undefined;

function createCase(inputs: CaseInputs = {}): string {
  const root = mkdtempSync(join(adminMobileRoot, '.compat-review-'));
  fixtureRoot = root;
  mkdirSync(join(root, 'scripts'));
  cpSync(join(scriptsDir, CHECKER), join(root, 'scripts', CHECKER));
  cpSync(join(scriptsDir, GENERATOR), join(root, 'scripts', GENERATOR));
  const rules = inputs.rules ?? realRulesText;
  if (rules !== null) {
    writeFileSync(join(root, 'scripts', RULES), rules, 'utf8');
  }
  const packageJson = inputs.packageJson ?? realPackageText;
  writeFileSync(join(root, 'package.json'), packageJson, 'utf8');
  writeFileSync(join(root, 'expo-compat-baseline.json'), inputs.baseline ?? realBaselineText, 'utf8');
  if (inputs.lock !== null) {
    writeFileSync(join(root, 'package-lock.json'), inputs.lock ?? realLockText, 'utf8');
  }

  // node_modules: copy the installed package.json of every name the mutated
  // package.json mentions (any section), plus semver (imported by the scripts).
  const nodeModules = join(root, 'node_modules');
  const pkg = JSON.parse(packageJson) as Json;
  const names = new Set<string>();
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    for (const name of Object.keys((pkg[field] as Json | undefined) ?? {})) {
      names.add(name);
    }
  }
  names.add('expo');
  for (const name of names) {
    if (name === 'semver') {
      cpSync(join(adminMobileRoot, 'node_modules', 'semver'), join(nodeModules, 'semver'), { recursive: true });
      continue;
    }
    const installed = join(adminMobileRoot, 'node_modules', name, 'package.json');
    if (existsSync(installed)) {
      mkdirSync(join(nodeModules, name), { recursive: true });
      cpSync(installed, join(nodeModules, name, 'package.json'));
    }
  }
  if (!existsSync(join(nodeModules, 'semver'))) {
    cpSync(join(adminMobileRoot, 'node_modules', 'semver'), join(nodeModules, 'semver'), { recursive: true });
  }
  writeFileSync(join(nodeModules, 'expo', 'bundledNativeModules.json'), realMatrixText, 'utf8');
  for (const [name, version] of Object.entries(inputs.installed ?? {})) {
    mkdirSync(join(nodeModules, name), { recursive: true });
    writeFileSync(join(nodeModules, name, 'package.json'), pretty({ name, version }), 'utf8');
  }
  return root;
}

function run(root: string, script: string): { status: number | null; output: string } {
  const env = { ...process.env };
  delete env.CI; // the generator refuses to run in CI
  const result = spawnSync(process.execPath, [join(root, 'scripts', script)], { cwd: root, encoding: 'utf8', env });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

function expectRejected(result: { status: number | null; output: string }, fragment: string): void {
  expect(result.output).not.toContain('OK: ');
  expect(result.status).toBe(1);
  expect(result.output).toContain(fragment);
}

function expectAccepted(result: { status: number | null; output: string }): void {
  expect(result.output).toContain('OK: ');
  expect(result.status).toBe(0);
}

afterEach(() => {
  if (fixtureRoot) {
    rmSync(fixtureRoot, { recursive: true, force: true });
    fixtureRoot = undefined;
  }
});

/** package.json with one field mutated. */
function withPackage(mutate: (pkg: Json) => void): string {
  const pkg = clone(realPackageText);
  mutate(pkg);
  return pretty(pkg);
}

/** Lockfile with a root-level entry for name@version (as `npm install` would record it). */
function lockWith(entries: Record<string, Json>): string {
  const lock = clone(realLockText);
  Object.assign(lock.packages, entries);
  return pretty(lock);
}

function withBaseline(mutate: (baseline: Json) => void): string {
  const baseline = clone(realBaselineText);
  mutate(baseline);
  return pretty(baseline);
}

describe('review 6215100151 B1: every dependency section is validated', () => {
  it.each(['optionalDependencies', 'peerDependencies'])(
    'checker rejects an SDK-matrix package at an out-of-range version under %s',
    (field) => {
      expect(realMatrix[CAMERA]).toBeTypeOf('string');
      const root = createCase({
        packageJson: withPackage((pkg) => {
          pkg[field] = { [CAMERA]: CAMERA_BAD };
        }),
        lock: lockWith({ [`node_modules/${CAMERA}`]: { version: CAMERA_BAD } }),
        installed: { [CAMERA]: CAMERA_BAD },
      });
      expectRejected(run(root, CHECKER), `"${CAMERA}"`);
    },
  );

  it.each(['optionalDependencies', 'peerDependencies'])(
    'generator refuses an SDK-matrix package at an out-of-range version under %s',
    (field) => {
      const root = createCase({
        packageJson: withPackage((pkg) => {
          pkg[field] = { [CAMERA]: CAMERA_BAD };
        }),
        installed: { [CAMERA]: CAMERA_BAD },
      });
      expectRejected(run(root, GENERATOR), `"${CAMERA}"`);
    },
  );

  it.each(['optionalDependencies', 'peerDependencies'])(
    'generator records an in-range SDK-matrix package declared under %s instead of omitting it',
    (field) => {
      const root = createCase({
        packageJson: withPackage((pkg) => {
          pkg[field] = { [CAMERA]: `~${CAMERA_OK}` };
        }),
        installed: { [CAMERA]: CAMERA_OK },
      });
      const result = run(root, GENERATOR);
      expect(result.status).toBe(0);
      const written = clone(readFileSync(join(root, 'expo-compat-baseline.json'), 'utf8'));
      expect(written.packages[CAMERA]).toBe(realMatrix[CAMERA]);
    },
  );

  it('checker rejects an optionalDependencies matrix package that the baseline does not cover', () => {
    const root = createCase({
      packageJson: withPackage((pkg) => {
        pkg.optionalDependencies = { [CAMERA]: `~${CAMERA_OK}` };
      }),
      lock: lockWith({ [`node_modules/${CAMERA}`]: { version: CAMERA_OK } }),
      installed: { [CAMERA]: CAMERA_OK },
    });
    expectRejected(run(root, CHECKER), `"${CAMERA}" is declared in package.json but the baseline does not cover it`);
  });
});

describe('review 6215100151 B1: SDK-matrix packages in the installed tree (package-lock.json)', () => {
  it('checker rejects a transitive matrix package at an out-of-range version', () => {
    const lock = clone(realLockText);
    expect(lock.packages['node_modules/expo-modules-core']).toBeDefined();
    lock.packages['node_modules/expo-modules-core'].version = '57.0.0';
    expectRejected(run(createCase({ lock: pretty(lock) }), CHECKER), '"expo-modules-core"');
  });

  it('checker rejects a nested copy of a matrix package at an out-of-range version', () => {
    const root = createCase({
      lock: lockWith({ [`node_modules/expo-router/node_modules/${CAMERA}`]: { version: CAMERA_BAD } }),
    });
    expectRejected(run(root, CHECKER), `"${CAMERA}"`);
  });

  it('checker rejects an aliased lockfile entry whose real name is a matrix package', () => {
    const root = createCase({
      lock: lockWith({ 'node_modules/camera-alias': { name: CAMERA, version: CAMERA_BAD } }),
    });
    expectRejected(run(root, CHECKER), `"${CAMERA}"`);
  });

  it('checker rejects a matrix package in the lockfile with no verifiable version', () => {
    const root = createCase({
      lock: lockWith({ [`node_modules/${CAMERA}`]: { resolved: '../camera', link: true } }),
    });
    expectRejected(run(root, CHECKER), `"${CAMERA}"`);
  });

  it('checker rejects a missing package-lock.json', () => {
    expectRejected(run(createCase({ lock: null }), CHECKER), 'package-lock.json');
  });

  it('checker rejects a lockfile without a "packages" map', () => {
    expectRejected(run(createCase({ lock: pretty({ lockfileVersion: 1, dependencies: {} }) }), CHECKER), 'package-lock.json');
  });
});

describe('review 6215100151 N1: placeholder and non-approved exclusion reasons', () => {
  const placeholders = [
    'TODO fix this later',
    'todo: explain why this is excluded',
    '  ToDo - write the real reason  ',
    'TBD',
    'TBD: decide once the SDK moves',
    'FIXME: real reason goes here',
    'fixme fixme fixme',
    'Not versioned by the Expo SDK native-module matrix',
    'not versioned by the expo sdk native-module matrix.',
    'Not versioned by the Expo SDK  native-module matrix.',
    '​'.repeat(12),
    'Unit-test runner. Not versioned by the Expo SDK.', // vitest's reason copied onto typescript
  ];

  it.each(placeholders)('checker rejects the typescript exclusion reason %j', (reason) => {
    const baseline = withBaseline((b) => {
      b.notInSdkMatrix.typescript.reason = reason;
    });
    expectRejected(run(createCase({ baseline }), CHECKER), 'notInSdkMatrix["typescript"].reason');
  });

  it('checker rejects an exclusion for a package that has no approved reason', () => {
    const root = createCase({
      packageJson: withPackage((pkg) => {
        pkg.dependencies['left-pad'] = '~1.3.0';
      }),
      baseline: withBaseline((b) => {
        b.notInSdkMatrix['left-pad'] = { range: '~1.3.0', reason: 'String padding helper for receipt printing.' };
      }),
      lock: lockWith({ 'node_modules/left-pad': { version: '1.3.0' } }),
      installed: { 'left-pad': '1.3.0' },
    });
    expectRejected(run(root, CHECKER), 'notInSdkMatrix["left-pad"]');
  });

  const placeholderRules = ['TODO fix this later', 'TBD: decide later on', 'FIXME: write the reason'];

  it.each(placeholderRules)('generator refuses the approved typescript reason %j', (reason) => {
    expect(realRulesText).not.toBeNull();
    const rules = (realRulesText as string).replace(
      /(^\s*typescript:\s*\n?\s*)'[^']*'/m,
      `$1${JSON.stringify(reason).replace(/"/g, "'")}`,
    );
    expect(rules).not.toBe(realRulesText);
    expectRejected(run(createCase({ rules }), GENERATOR), 'typescript');
  });
});

describe('review 6215100151 N2: one package, one specification across dependency sections', () => {
  // [section holding the different spec, section holding the original spec, different spec].
  // Each pair is a silent shadow on a38b8b3: the different spec sits where that
  // checker never looks (devDependencies wins the spread; optional/peer are ignored).
  // The optional/peer specs are in range, so only the conflict rule can reject them.
  const conflicts: Array<[string, string, string]> = [
    ['dependencies', 'devDependencies', '*'],
    ['optionalDependencies', 'dependencies', '58.0.32'],
    ['peerDependencies', 'dependencies', '58.0.32'],
  ];

  it.each(conflicts)('checker rejects expo-router in %s and %s with a different spec (%s)', (first, second, spec) => {
    const root = createCase({
      packageJson: withPackage((pkg) => {
        const original = pkg.dependencies['expo-router'];
        delete pkg.dependencies['expo-router'];
        pkg[first] = { ...(pkg[first] ?? {}), 'expo-router': spec };
        pkg[second] = { ...(pkg[second] ?? {}), 'expo-router': original };
      }),
    });
    expectRejected(run(root, CHECKER), '"expo-router" is declared with different specifications');
  });

  it('generator refuses expo-router declared in dependencies and devDependencies with different specs', () => {
    const root = createCase({
      packageJson: withPackage((pkg) => {
        pkg.devDependencies['expo-router'] = '*';
      }),
    });
    expectRejected(run(root, GENERATOR), '"expo-router"');
  });

  it('control: checker accepts the same spec repeated in dependencies and peerDependencies', () => {
    const root = createCase({
      packageJson: withPackage((pkg) => {
        pkg.peerDependencies = { 'expo-router': pkg.dependencies['expo-router'] };
      }),
    });
    expectAccepted(run(root, CHECKER));
  });
});

describe('review 6215100151 N3: excluded packages need a bounded range', () => {
  const unbounded = ['*', 'x', '>=6.0.0', '~6.0.3 || >=7.0.0'];

  it.each(unbounded)('checker rejects typescript declared and recorded as %j', (spec) => {
    const root = createCase({
      packageJson: withPackage((pkg) => {
        pkg.devDependencies.typescript = spec;
      }),
      baseline: withBaseline((b) => {
        b.notInSdkMatrix.typescript.range = spec;
      }),
    });
    expectRejected(run(root, CHECKER), '"typescript"');
  });

  it.each(['latest', ''])('checker rejects typescript declared and recorded as %j', (spec) => {
    const root = createCase({
      packageJson: withPackage((pkg) => {
        pkg.devDependencies.typescript = spec;
      }),
      baseline: withBaseline((b) => {
        b.notInSdkMatrix.typescript.range = spec;
      }),
    });
    expectRejected(run(root, CHECKER), 'typescript');
  });

  it.each(['*', '>=58.0.0', '>=57.0.0 <60.0.0'])('checker rejects expo itself declared and recorded as %j', (spec) => {
    const root = createCase({
      packageJson: withPackage((pkg) => {
        pkg.dependencies.expo = spec;
      }),
      baseline: withBaseline((b) => {
        b.notInSdkMatrix.expo.range = spec;
      }),
    });
    expectRejected(run(root, CHECKER), '"expo"');
  });

  it('generator refuses an unbounded excluded range', () => {
    const root = createCase({
      packageJson: withPackage((pkg) => {
        pkg.devDependencies.typescript = '*';
      }),
    });
    expectRejected(run(root, GENERATOR), '"typescript"');
  });
});

describe('review 6215100151 N4: npm overrides and yarn resolutions touching matrix packages', () => {
  const rejected: Array<[string, Json, string]> = [
    ['overrides: out-of-range version', { overrides: { [CAMERA]: CAMERA_BAD } }, CAMERA],
    ['overrides: wildcard on a declared matrix package', { overrides: { 'expo-router': '*' } }, 'expo-router'],
    ['overrides: nested under another package', { overrides: { 'expo-router': { [CAMERA]: CAMERA_BAD } } }, CAMERA],
    ['overrides: name@range selector', { overrides: { [`${CAMERA}@~58.0.0`]: CAMERA_BAD } }, CAMERA],
    ['overrides: non-semver target', { overrides: { [CAMERA]: 'github:expo/expo#main' } }, CAMERA],
    ['resolutions: glob path', { resolutions: { [`**/${CAMERA}`]: CAMERA_BAD } }, CAMERA],
    ['resolutions: scoped parent path', { resolutions: { [`@expo/ui/${CAMERA}`]: CAMERA_BAD } }, CAMERA],
  ];

  it.each(rejected)('checker rejects %s', (_label, fields, name) => {
    const root = createCase({ packageJson: withPackage((pkg) => Object.assign(pkg, fields)) });
    expectRejected(run(root, CHECKER), `"${name}"`);
  });

  it('generator refuses an out-of-range override of a matrix package', () => {
    const root = createCase({ packageJson: withPackage((pkg) => Object.assign(pkg, { overrides: { [CAMERA]: CAMERA_BAD } })) });
    expectRejected(run(root, GENERATOR), `"${CAMERA}"`);
  });

  const accepted: Array<[string, Json]> = [
    ['overrides: in-range version of a matrix package', { overrides: { [CAMERA]: `~${CAMERA_OK}` } }],
    ['overrides: $reference to the declared spec', { overrides: { 'expo-router': '$expo-router' } }],
    ['overrides: package outside the matrix', { overrides: { 'left-pad': '1.3.0' } }],
  ];

  it.each(accepted)('control: checker accepts %s', (_label, fields) => {
    const root = createCase({ packageJson: withPackage((pkg) => Object.assign(pkg, fields)) });
    expectAccepted(run(root, CHECKER));
  });
});
