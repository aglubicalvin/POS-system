#!/usr/bin/env node
/**
 * Blocking, deterministic Expo SDK compatibility check for admin-mobile.
 *
 * It validates the committed dependency set against the committed baseline
 * (expo-compat-baseline.json) and against the compatibility matrix that ships
 * inside the installed `expo` package. No network calls, no upstream metadata:
 * an unchanged commit always produces the same verdict.
 *
 * What it verifies
 *   1. The baseline file exists, parses without duplicate keys, and matches the
 *      expected schema (no unknown properties, no missing required properties).
 *   2. The installed expo version matches the baseline anchor.
 *   3. The installed SDK matrix is a valid object of package name to range, and
 *      still matches the committed ranges.
 *   4. Every declared package, in ANY dependency section (dependencies,
 *      devDependencies, optionalDependencies, peerDependencies), is either
 *      covered by the matrix or explicitly recorded as "not versioned by the
 *      SDK" with the approved reason from scripts/expo-compat-rules.mjs. A
 *      package declared in two sections with different specifications fails.
 *   5. A package that exists in the installed SDK matrix can never be moved to
 *      notInSdkMatrix: exclusions are cross-checked against the live matrix, so
 *      reclassification cannot bypass version validation.
 *   6. Declared ranges are a subset of the SDK's allowed range, so any version
 *      an install could pick stays inside the SDK contract.
 *   7. Installed versions satisfy both the declared range and the matrix range;
 *      a declared-but-uninstalled package is reported as missing.
 *   8. npm "overrides" and yarn "resolutions" that target an SDK-matrix
 *      package stay inside the SDK range.
 *   9. Every SDK-matrix package recorded in package-lock.json (at any depth,
 *      including transitive and aliased entries) satisfies the SDK range.
 *  10. Packages outside the matrix (including expo itself) declare a bounded
 *      range, and expo stays inside the SDK major recorded in the baseline.
 *
 * Exit codes: 0 = compatible, 1 = incompatible or unverifiable.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import semver from 'semver';

import {
  approvedReasonProblem,
  collectDeclaredDependencies,
  collectLockfileMatrixPackages,
  collectOverrides,
  excludedRangeProblem,
  isPlainObject,
  parseJsonStrict,
  validateAgainstMatrix,
  validateExclusionReason,
} from './expo-compat-rules.mjs';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const baselinePath = join(projectRoot, 'expo-compat-baseline.json');
const pkgJsonPath = join(projectRoot, 'package.json');
const lockPath = join(projectRoot, 'package-lock.json');
const nodeModules = join(projectRoot, 'node_modules');
const expoPkgPath = join(nodeModules, 'expo', 'package.json');
const matrixPath = join(nodeModules, 'expo', 'bundledNativeModules.json');

const failures = [];
const notes = [];

function fail(message) {
  failures.push(message);
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function readJson(file, label) {
  if (!existsSync(file)) {
    fail(`cannot read ${label}: ${file} is missing. Run \`npm ci\` before this check.`);
    return null;
  }
  try {
    return parseJsonStrict(readFileSync(file, 'utf8'), label);
  } catch (error) {
    fail(`cannot read ${label}: ${file} is not valid JSON (${error.message}).`);
    return null;
  }
}

function readInstalledVersion(name) {
  const file = join(nodeModules, name, 'package.json');
  if (!existsSync(file)) {
    return { present: false, version: null };
  }
  try {
    const pkg = parseJsonStrict(readFileSync(file, 'utf8'), `node_modules/${name}/package.json`);
    return {
      present: true,
      version: isPlainObject(pkg) && typeof pkg.version === 'string' ? pkg.version : null,
    };
  } catch (error) {
    fail(`cannot read installed package metadata for "${name}": ${error.message}`);
    return { present: true, version: null };
  }
}

const ALLOWED_TOP_LEVEL = new Set([
  'description',
  'expo',
  'sdkVersion',
  'source',
  'packages',
  'notInSdkMatrix',
]);
const REQUIRED_TOP_LEVEL = ['expo', 'sdkVersion', 'packages', 'notInSdkMatrix'];
const ALLOWED_EXCLUSION_KEYS = new Set(['range', 'reason']);

function validateMatrixShape(matrix) {
  if (!isPlainObject(matrix)) {
    fail('installed expo/bundledNativeModules.json must be a JSON object of package name to version range.');
    return false;
  }
  let ok = true;
  for (const [name, range] of Object.entries(matrix)) {
    if (name.length === 0) {
      fail('installed expo/bundledNativeModules.json contains an empty package name.');
      ok = false;
      continue;
    }
    if (typeof range !== 'string' || range.trim().length === 0) {
      fail(`installed expo/bundledNativeModules.json["${name}"] must be a non-empty version-range string.`);
      ok = false;
      continue;
    }
    if (semver.validRange(range) === null) {
      fail(`installed expo/bundledNativeModules.json["${name}"] has an invalid version range "${range}".`);
      ok = false;
    }
  }
  return ok;
}

function validateBaselineShape(baseline, matrix) {
  if (!isPlainObject(baseline)) {
    fail('baseline is invalid: expected a JSON object.');
    return false;
  }

  let ok = true;
  for (const key of Object.keys(baseline)) {
    if (!ALLOWED_TOP_LEVEL.has(key)) {
      fail(`baseline is invalid: unexpected top-level property "${key}".`);
      ok = false;
    }
  }
  for (const key of REQUIRED_TOP_LEVEL) {
    if (!hasOwn(baseline, key)) {
      fail(`baseline is invalid: missing required property "${key}".`);
      ok = false;
    }
  }
  if (typeof baseline.expo !== 'string' || semver.valid(baseline.expo) === null) {
    fail('baseline is invalid: `expo` must be an exact version string.');
    ok = false;
  }
  if (typeof baseline.sdkVersion !== 'string' || !/^\d+\.0\.0$/.test(baseline.sdkVersion)) {
    fail('baseline is invalid: `sdkVersion` must look like "58.0.0".');
    ok = false;
  }
  if (!isPlainObject(baseline.packages)) {
    fail('baseline is invalid: `packages` must be an object of package name to SDK range.');
    ok = false;
  }
  if (!isPlainObject(baseline.notInSdkMatrix)) {
    fail('baseline is invalid: `notInSdkMatrix` must be an object.');
    ok = false;
  }
  if (!ok) {
    return false;
  }

  for (const [name, range] of Object.entries(baseline.packages)) {
    if (name.length === 0) {
      fail('baseline is invalid: `packages` contains an empty package name.');
      ok = false;
      continue;
    }
    if (typeof range !== 'string' || range.trim().length === 0) {
      fail(`baseline is invalid: packages["${name}"] must be a non-empty SDK range string.`);
      ok = false;
      continue;
    }
    if (semver.validRange(range) === null) {
      fail(`baseline is invalid: packages["${name}"] has an invalid range "${range}".`);
      ok = false;
    }
  }

  for (const [name, entry] of Object.entries(baseline.notInSdkMatrix)) {
    if (name.length === 0) {
      fail('baseline is invalid: `notInSdkMatrix` contains an empty package name.');
      ok = false;
      continue;
    }
    if (!isPlainObject(entry)) {
      fail(`baseline is invalid: notInSdkMatrix["${name}"] must be an object.`);
      ok = false;
      continue;
    }
    for (const key of Object.keys(entry)) {
      if (!ALLOWED_EXCLUSION_KEYS.has(key)) {
        fail(`baseline is invalid: notInSdkMatrix["${name}"] has unexpected property "${key}".`);
        ok = false;
      }
    }
    if (typeof entry.range !== 'string' || entry.range.trim().length === 0) {
      fail(`baseline is invalid: notInSdkMatrix["${name}"].range must be a non-empty string.`);
      ok = false;
    }
    const reasonError = validateExclusionReason(entry.reason);
    if (reasonError) {
      fail(`baseline is invalid: notInSdkMatrix["${name}"].reason ${reasonError}.`);
      ok = false;
    } else {
      // Same contract as the generator. Not structural: later checks still run,
      // so every problem is reported in one pass.
      const approvalError = approvedReasonProblem(name, entry.reason);
      if (approvalError) {
        fail(`baseline is invalid: notInSdkMatrix["${name}"].reason ${approvalError}.`);
      }
    }

    // Fail closed: a package that exists in the installed SDK matrix has an
    // upstream compatibility contract and must be validated against it. Moving
    // it to notInSdkMatrix would bypass the subset and installed-version checks.
    if (hasOwn(matrix, name)) {
      fail(
        `"${name}" is present in the installed Expo SDK matrix (${matrix[name]}) and cannot be classified as notInSdkMatrix.\n` +
          '    Remove the exclusion so the SDK range is enforced.',
      );
      ok = false;
    }

    // The two sections must be disjoint.
    if (hasOwn(baseline.packages, name)) {
      fail(`"${name}" is classified in both packages and notInSdkMatrix; the sections must be disjoint.`);
      ok = false;
    }
  }

  return ok;
}

const baseline = readJson(baselinePath, 'compatibility baseline');
const pkgJson = readJson(pkgJsonPath, 'package.json');
const expoPkg = readJson(expoPkgPath, 'installed expo package.json');
const matrix = readJson(matrixPath, 'installed expo/bundledNativeModules.json');

const lockJson = readJson(lockPath, 'package-lock.json');

let inputsOk = false;
let declaredInfo = null;
let overrideEntries = [];
let lockEntries = [];

if (failures.length === 0) {
  // Structural validation. Every problem is reported; the version checks below
  // run only when the inputs are structurally sound.
  const collected = collectDeclaredDependencies(pkgJson);
  const overrides = collectOverrides(pkgJson);
  for (const problem of [...collected.problems, ...overrides.problems]) {
    fail(problem);
  }
  const pkgOk = collected.problems.length === 0 && overrides.problems.length === 0;
  const expoOk = isPlainObject(expoPkg);
  if (!expoOk) {
    fail('installed expo package.json must be a JSON object.');
  }
  const matrixOk = validateMatrixShape(matrix);
  const baselineOk = validateBaselineShape(baseline, matrixOk ? matrix : {});
  const lock = collectLockfileMatrixPackages(lockJson, matrixOk ? matrix : {});
  for (const problem of lock.problems) {
    fail(problem);
  }
  inputsOk = pkgOk && expoOk && matrixOk && baselineOk && lock.problems.length === 0;
  declaredInfo = collected.declared;
  overrideEntries = overrides.entries;
  lockEntries = lock.entries;
}

if (inputsOk) {
  // name -> specification, across every dependency section.
  const declared = Object.create(null);
  for (const [name, entry] of Object.entries(declaredInfo)) {
    declared[name] = entry.spec;
  }

  // Declared packages (all sections), overrides/resolutions and the installed
  // tree recorded in package-lock.json, validated against the SDK matrix.
  for (const problem of validateAgainstMatrix({
    declared: declaredInfo,
    overrides: overrideEntries,
    lockEntries,
    matrix,
    semver,
  })) {
    fail(problem);
  }

  // 1. Installed expo must be exactly what the baseline was generated from.
  const expoVersion = expoPkg.version;
  if (typeof expoVersion !== 'string' || semver.valid(expoVersion) === null) {
    fail(`cannot determine the installed expo version from ${expoPkgPath}.`);
  } else if (expoVersion !== baseline.expo) {
    fail(
      `installed expo is ${expoVersion} but the baseline was generated for expo ${baseline.expo}.\n` +
        '    The SDK compatibility matrix may have changed. Run `npm run expo:baseline:generate`,\n' +
        '    review the diff, and commit it with the dependency change.',
    );
  } else {
    const sdkMajor = Number.parseInt(expoVersion.split('.')[0], 10);
    const expectedSdk = `${sdkMajor}.0.0`;
    if (expectedSdk !== baseline.sdkVersion) {
      fail(`baseline sdkVersion is ${baseline.sdkVersion} but expo ${expoVersion} implies ${expectedSdk}.`);
    }
  }

  // 2. Installed SDK metadata must still match the committed ranges.
  for (const [name, range] of Object.entries(baseline.packages)) {
    const live = hasOwn(matrix, name) ? matrix[name] : undefined;
    if (live === undefined) {
      fail(
        `SDK metadata drift: "${name}" is in the baseline but no longer in the installed expo matrix.\n` +
          '    Run `npm run expo:baseline:generate` and review the diff.',
      );
    } else if (live !== range) {
      fail(
        `SDK metadata drift: "${name}" baseline range ${range} but installed matrix says ${live}.\n` +
          '    Run `npm run expo:baseline:generate` and review the diff.',
      );
    }
  }
  for (const name of Object.keys(baseline.packages)) {
    const declaredRange = declared[name];
    if (declaredRange === undefined) {
      notes.push(`baseline lists "${name}" but package.json no longer declares it; regenerate the baseline.`);
      fail(`stale baseline entry: "${name}" is no longer a declared dependency.`);
    }
  }

  // 3. Every declared package must be covered, one way or the other.
  for (const name of Object.keys(declared).sort()) {
    const inMatrix = hasOwn(baseline.packages, name);
    const inExplicit = hasOwn(baseline.notInSdkMatrix, name);
    if (!inMatrix && !inExplicit) {
      fail(
        `"${name}" is declared in package.json but the baseline does not cover it.\n` +
          '    Run `npm run expo:baseline:generate`, review the diff, and commit it.',
      );
    }
  }

  // 4. Matrix packages: declared range inside the SDK range, installed version inside both.
  for (const [name, sdkRange] of Object.entries(baseline.packages).sort(([a], [b]) => a.localeCompare(b))) {
    const declaredRange = declared[name];
    if (declaredRange === undefined) {
      continue; // already reported as a stale baseline entry above
    }

    if (semver.validRange(declaredRange) === null) {
      continue; // reported by validateAgainstMatrix
    }
    // The subset check against the SDK range is done by validateAgainstMatrix,
    // which sees every dependency section.

    const installed = readInstalledVersion(name);
    if (!installed.present) {
      fail(`"${name}": declared in package.json but not installed in node_modules (missing required package).`);
      continue;
    }
    if (installed.version === null || semver.valid(installed.version) === null) {
      fail(
        `"${name}": installed node_modules/${name}/package.json has an invalid version "${installed.version}".\n` +
          '    Compatibility cannot be established from unverifiable package metadata.',
      );
      continue;
    }
    if (!semver.satisfies(installed.version, sdkRange)) {
      fail(`"${name}": installed ${installed.version} does not satisfy the SDK range ${sdkRange}.`);
    } else if (!semver.satisfies(installed.version, declaredRange)) {
      fail(`"${name}": installed ${installed.version} does not satisfy the declared range ${declaredRange}.`);
    }
  }

  // 5. Packages outside the SDK matrix: still declared, still installed, still recorded.
  for (const [name, entry] of Object.entries(baseline.notInSdkMatrix).sort(([a], [b]) => a.localeCompare(b))) {
    const declaredRange = declared[name];
    if (declaredRange === undefined) {
      fail(`stale baseline entry: "${name}" is recorded in notInSdkMatrix but is no longer declared.`);
      continue;
    }
    if (entry.range !== declaredRange) {
      fail(
        `"${name}": package.json declares ${declaredRange} but the baseline records ${entry.range}.\n` +
          '    Run `npm run expo:baseline:generate` and review the diff.',
      );
    }

    // Fail closed: a package outside the SDK matrix has no upstream range to
    // fall back on, so a specification this checker cannot evaluate (file:,
    // git+, workspace:, a URL, a tag) must never be treated as verified.
    const rangeIsSemver = semver.validRange(declaredRange) !== null;
    if (rangeIsSemver) {
      const sdkMajor = Number.parseInt(String(baseline.sdkVersion).split('.')[0], 10);
      const boundError = excludedRangeProblem(name, declaredRange, sdkMajor, semver);
      if (boundError) {
        fail(boundError);
      }
    } else {
      fail(
        `"${name}": package.json declares "${declaredRange}", which is not a semver range.\n` +
          '    This package is outside the Expo SDK matrix, so there is no upstream range to\n' +
          '    verify it against; a non-semver specification cannot be checked and is not\n' +
          '    accepted silently. Declare a semver range, or extend this checker to resolve\n' +
          '    the specification before the requirement changes.',
      );
    }

    const installed = readInstalledVersion(name);
    if (!installed.present) {
      fail(`"${name}": declared in package.json but not installed in node_modules (missing required package).`);
    } else if (installed.version === null || semver.valid(installed.version) === null) {
      fail(
        `"${name}": installed node_modules/${name}/package.json has an invalid version "${installed.version}".\n` +
          '    Compatibility cannot be established from unverifiable package metadata.',
      );
    } else if (rangeIsSemver && !semver.satisfies(installed.version, declaredRange)) {
      fail(`"${name}": installed ${installed.version} does not satisfy the declared range ${declaredRange}.`);
    }
    notes.push(`"${name}" is outside the SDK matrix and explicitly handled (${entry.range}).`);
  }
}

const checkedCount =
  isPlainObject(baseline) && isPlainObject(baseline.packages) ? Object.keys(baseline.packages).length : 0;

if (failures.length > 0) {
  console.error('\nFAILED: Expo SDK compatibility check\n');
  for (const failure of failures) {
    console.error(`  - ${failure}`);
  }
  console.error(`\n  ${failures.length} problem(s) across ${checkedCount} matrix packages.\n`);
  process.exit(1);
}

console.log(`\nOK: Expo SDK compatibility - expo ${baseline.expo} (SDK ${baseline.sdkVersion})`);
console.log(`  ${checkedCount} matrix packages satisfy the committed baseline and the installed SDK metadata.`);
console.log(
  `  ${Object.keys(baseline.notInSdkMatrix).length} packages outside the SDK matrix are explicitly recorded.`,
);
console.log(`  ${lockEntries.length} SDK-matrix packages in package-lock.json satisfy the installed SDK matrix.`);
if (process.env.VERBOSE === '1') {
  for (const note of notes) {
    console.log(`  - ${note}`);
  }
}
console.log('');
