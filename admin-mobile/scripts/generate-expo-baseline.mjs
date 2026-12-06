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
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import semver from 'semver';

import {
  NOT_IN_SDK_MATRIX_REASONS,
  isPlainObject,
  parseJsonStrict,
  validateExclusionReason,
} from './expo-compat-rules.mjs';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const expoPkgPath = join(projectRoot, 'node_modules', 'expo', 'package.json');
const matrixPath = join(projectRoot, 'node_modules', 'expo', 'bundledNativeModules.json');
const pkgJsonPath = join(projectRoot, 'package.json');
const baselinePath = join(projectRoot, 'expo-compat-baseline.json');

function fail(message) {
  console.error(`\nERROR: expo-baseline: ${message}\n`);
  process.exit(1);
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
]) {
  if (!existsSync(file)) {
    fail(`cannot find ${label} at ${file}. Run \`npm ci\` first.`);
  }
}

let expoPkg;
let matrix;
let pkgJson;
try {
  expoPkg = parseJsonStrict(readFileSync(expoPkgPath, 'utf8'), 'installed expo package.json');
  matrix = parseJsonStrict(readFileSync(matrixPath, 'utf8'), 'installed expo/bundledNativeModules.json');
  pkgJson = parseJsonStrict(readFileSync(pkgJsonPath, 'utf8'), 'project package.json');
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

const declared = {
  ...(pkgJson.dependencies || {}),
  ...(pkgJson.devDependencies || {}),
};

for (const [name, range] of Object.entries(declared)) {
  if (typeof range !== 'string' || range.trim().length === 0) {
    fail(`package.json dependency "${name}" must be a non-empty string.`);
  }
}

const packages = {};
const notInSdkMatrix = {};
const unknownReason = [];
const invalidReason = [];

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
