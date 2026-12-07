#!/usr/bin/env node
/**
 * Generates admin-mobile/expo-compat-baseline.json from the Expo SDK that is
 * actually installed in node_modules.
 *
 * The baseline is the deterministic, committed record of "which package
 * versions the Expo SDK in this project considers compatible". It exists so CI
 * can validate the committed dependency set offline, instead of asking the
 * moving target that is api.expo.dev/v2/sdks/<sdk>/native-modules.
 *
 * This script is ONLY ever run by a developer, on purpose:
 *   npm run expo:baseline:generate
 * then the resulting diff is reviewed and committed.
 *
 * It refuses to run when CI is set, and it never fetches remote metadata.
 * Source of truth: node_modules/expo/bundledNativeModules.json
 *
 * A declared package that the SDK does not version must have an approved
 * explanation in scripts/expo-compat-rules.mjs. The generator fails rather than
 * inventing a generic reason, so a new dependency cannot quietly become an
 * exclusion.
 *
 * It reads the same inputs as the checker through the shared helpers: every
 * dependency section (dependencies, devDependencies, optionalDependencies,
 * peerDependencies), npm overrides / yarn resolutions, and the SDK-matrix
 * packages recorded in package-lock.json. It refuses to write a baseline when
 * any of them conflicts with the installed SDK matrix, when a package is
 * declared twice with different specifications, or when an excluded package
 * has an unbounded range.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import semver from 'semver';

import {
  NOT_IN_SDK_MATRIX_REASONS,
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
const expoPkgPath = join(projectRoot, 'node_modules', 'expo', 'package.json');
const matrixPath = join(projectRoot, 'node_modules', 'expo', 'bundledNativeModules.json');
const pkgJsonPath = join(projectRoot, 'package.json');
const lockPath = join(projectRoot, 'package-lock.json');
const baselinePath = join(projectRoot, 'expo-compat-baseline.json');

function fail(message) {
  console.error(`\nERROR: expo-baseline: ${message}\n`);
  process.exit(1);
}

function failAll(heading, problems) {
  fail(`${heading}\n${problems.map((problem) => `  - ${problem}`).join('\n')}`);
}

if (process.env.CI === 'true' || process.env.CI === '1') {
  fail(
    'refusing to regenerate the baseline in CI. The baseline is committed and reviewed source code; ' +
      'run `npm run expo:baseline:generate` locally and commit the diff.',
  );
}

for (const [label, file] of [
  ['installed expo package.json', expoPkgPath],
  ['installed expo/bundledNativeModules.json', matrixPath],
  ['project package.json', pkgJsonPath],
  ['project package-lock.json', lockPath],
]) {
  if (!existsSync(file)) {
    fail(`cannot find ${label} at ${file}. Run \`npm ci\` first.`);
  }
}

let expoPkg;
let matrix;
let pkgJson;
let lockJson;
try {
  expoPkg = parseJsonStrict(readFileSync(expoPkgPath, 'utf8'), 'installed expo package.json');
  matrix = parseJsonStrict(readFileSync(matrixPath, 'utf8'), 'installed expo/bundledNativeModules.json');
  pkgJson = parseJsonStrict(readFileSync(pkgJsonPath, 'utf8'), 'project package.json');
  lockJson = parseJsonStrict(readFileSync(lockPath, 'utf8'), 'project package-lock.json');
} catch (error) {
  fail(error.message);
}

if (!isPlainObject(matrix)) {
  fail(`unexpected contents in ${matrixPath}; expected an object of package name to version range.`);
}
for (const [name, range] of Object.entries(matrix)) {
  if (name.length === 0) {
    fail(`unexpected empty package name in ${matrixPath}.`);
  }
  if (typeof range !== 'string' || range.trim().length === 0) {
    fail(`unexpected range for "${name}" in ${matrixPath}; expected a non-empty string.`);
  }
  if (semver.validRange(range) === null) {
    fail(`unexpected range "${range}" for "${name}" in ${matrixPath}.`);
  }
}

if (!isPlainObject(expoPkg) || typeof expoPkg.version !== 'string') {
  fail(`cannot determine the installed expo version from ${expoPkgPath}.`);
}

const sdkMajor = Number.parseInt(expoPkg.version.split('.')[0], 10);
if (!Number.isInteger(sdkMajor) || sdkMajor <= 0) {
  fail(`cannot derive an SDK major version from expo@${expoPkg.version}.`);
}

if (!isPlainObject(pkgJson)) {
  fail(`unexpected contents in ${pkgJsonPath}; expected a JSON object.`);
}

// Same collection and matrix rules as the checker (scripts/expo-compat-rules.mjs).
const collected = collectDeclaredDependencies(pkgJson);
const overrides = collectOverrides(pkgJson);
const lock = collectLockfileMatrixPackages(lockJson, matrix);
const inputProblems = [...collected.problems, ...overrides.problems, ...lock.problems];
if (inputProblems.length > 0) {
  failAll('package.json / package-lock.json cannot be used to generate a baseline:', inputProblems);
}
const matrixProblems = validateAgainstMatrix({
  declared: collected.declared,
  overrides: overrides.entries,
  lockEntries: lock.entries,
  matrix,
  semver,
});
if (matrixProblems.length > 0) {
  failAll('dependencies conflict with the installed Expo SDK matrix; fix them before generating:', matrixProblems);
}

const declared = Object.create(null);
for (const [name, entry] of Object.entries(collected.declared)) {
  declared[name] = entry.spec;
}

const packages = {};
const notInSdkMatrix = {};
const unknownReason = [];
const invalidReason = [];
const unboundedRange = [];

for (const name of Object.keys(declared).sort()) {
  const declaredRange = declared[name];
  if (Object.prototype.hasOwnProperty.call(matrix, name)) {
    packages[name] = matrix[name];
    continue;
  }

  const reason = NOT_IN_SDK_MATRIX_REASONS[name];
  if (typeof reason !== 'string') {
    unknownReason.push(name);
    continue;
  }
  const reasonError = validateExclusionReason(reason);
  if (reasonError) {
    invalidReason.push(`${name}: ${reasonError}`);
    continue;
  }
  const rangeError = excludedRangeProblem(name, declaredRange, sdkMajor, semver);
  if (rangeError) {
    unboundedRange.push(rangeError);
    continue;
  }
  notInSdkMatrix[name] = { range: declaredRange, reason };
}

if (unknownReason.length > 0) {
  fail(
    `no approved explanation for: ${unknownReason.join(', ')}.\n` +
      '  Add an entry to NOT_IN_SDK_MATRIX_REASONS in scripts/expo-compat-rules.mjs, then re-run.',
  );
}
if (invalidReason.length > 0) {
  fail(`invalid approved explanation(s): ${invalidReason.join('; ')}.`);
}
if (unboundedRange.length > 0) {
  failAll('packages outside the SDK matrix must declare a bounded range:', unboundedRange);
}

const baseline = {
  description:
    'Deterministic Expo SDK compatibility baseline for admin-mobile. Generated from ' +
    'node_modules/expo/bundledNativeModules.json; committed and reviewed like source code. ' +
    'Regenerate deliberately with `npm run expo:baseline:generate`.',
  expo: expoPkg.version,
  sdkVersion: `${sdkMajor}.0.0`,
  source: 'node_modules/expo/bundledNativeModules.json',
  packages,
  notInSdkMatrix,
};

writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`, 'utf8');

console.log(`OK: wrote ${baselinePath}`);
console.log(`  expo ${baseline.expo} (SDK ${baseline.sdkVersion})`);
console.log(`  ${Object.keys(packages).length} matrix packages, ${Object.keys(notInSdkMatrix).length} explicitly handled`);
console.log('\nReview the diff before committing: the baseline is the contract CI enforces.\n');
