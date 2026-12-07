/**
 * Shared rules for the Expo SDK compatibility baseline.
 *
 * Both scripts/check-expo-compat.mjs and scripts/generate-expo-baseline.mjs import
 * this module so the checker and the generator enforce the same contract:
 *
 *   - JSON is parsed with duplicate-key detection, because JSON.parse silently
 *     keeps the last duplicate and would hide a tampered baseline.
 *   - Every package outside the SDK matrix must carry an explicit, specific
 *     reason. The generic fallback text is rejected.
 *
 * This file has no dependencies and no side effects.
 */

export const MIN_REASON_LENGTH = 10;

/**
 * The old generator wrote this text for any package it did not recognise. It is
 * deliberately rejected: it documents nothing and would let a new dependency
 * bypass review by being auto-labelled.
 */
export const GENERIC_REASONS = new Set([
  'Not versioned by the Expo SDK native-module matrix.',
]);

/**
 * Approved explanations for packages that are declared in package.json but are
 * not versioned by the Expo SDK's bundledNativeModules matrix. The generator
 * refuses to run when a declared package has no entry here.
 */
export const NOT_IN_SDK_MATRIX_REASONS = {
  expo: 'The Expo SDK package itself. Its installed version is the anchor of this baseline (the `expo` field above), so it is not a matrix entry.',
  '@expo/log-box':
    'Expo Metro/LogBox runtime helper. Published outside the SDK native-module matrix; pinned to an exact version here.',
  '@supabase/supabase-js': 'Backend client library. Not an Expo module, not versioned by the Expo SDK.',
  semver: 'Build-time tooling used by scripts/check-expo-compat.mjs. Not shipped to the app bundle.',
  typescript: 'Compiler tooling. Not versioned by the Expo SDK.',
  vitest: 'Unit-test runner. Not versioned by the Expo SDK.',
  '@types/react': 'Type declarations for React. Follows the React version pinned by the Expo SDK.',
};

export function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

/**
 * Canonical form used to compare reasons: Unicode-normalised, invisible format
 * characters (zero-width spaces etc.) removed, whitespace collapsed, trimmed.
 */
function normaliseReason(text) {
  return text
    .normalize('NFKC')
    .replace(/\p{Cf}/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

/** Lower-case, no trailing punctuation: catches cosmetic variants of the generic text. */
function genericKey(text) {
  return normaliseReason(text).toLowerCase().replace(/[\s.!?;:,]+$/u, '');
}

const GENERIC_KEYS = new Set([...GENERIC_REASONS].map(genericKey));

/** Placeholder words that mean "no reason was written yet". */
const PLACEHOLDER = /\b(?:todo|tbd|fixme|placeholder)\b/iu;

/**
 * Returns null when the reason is acceptable, otherwise a short diagnostic.
 * A reason must be a string, non-empty after normalisation, long enough to say
 * something, free of placeholder words (TODO, TBD, FIXME), and not a variant of
 * the generic fallback. The checker additionally requires the exact approved
 * text from NOT_IN_SDK_MATRIX_REASONS (see approvedReasonProblem).
 */
export function validateExclusionReason(reason) {
  if (typeof reason !== 'string') {
    return 'must be a string';
  }
  const normalised = normaliseReason(reason);
  if (normalised.length === 0) {
    return 'must not be empty';
  }
  if (normalised.length < MIN_REASON_LENGTH) {
    return `must be at least ${MIN_REASON_LENGTH} characters`;
  }
  if (PLACEHOLDER.test(normalised)) {
    return 'must not be a placeholder (TODO, TBD, FIXME)';
  }
  if (GENERIC_KEYS.has(genericKey(normalised))) {
    return 'must be specific, not the generic fallback';
  }
  return null;
}

/**
 * The checker enforces the same contract as the generator: an excluded package
 * must have an approved explanation in NOT_IN_SDK_MATRIX_REASONS, and the
 * baseline must carry exactly that text. A hand-edited baseline therefore
 * cannot introduce a new exclusion or a different reason without a reviewed
 * change to this file.
 */
export function approvedReasonProblem(name, reason) {
  if (!hasOwn(NOT_IN_SDK_MATRIX_REASONS, name)) {
    return `has no approved explanation for "${name}" in NOT_IN_SDK_MATRIX_REASONS (scripts/expo-compat-rules.mjs)`;
  }
  if (reason !== NOT_IN_SDK_MATRIX_REASONS[name]) {
    return 'does not match the approved explanation in NOT_IN_SDK_MATRIX_REASONS (scripts/expo-compat-rules.mjs); regenerate the baseline';
  }
  return null;
}

/**
 * Every package.json section that can put a package into the installed tree.
 *
 * peerDependencies rule: a peer range is the app's statement of which versions
 * it runs with, and npm 7+ installs peer dependencies by default. For an
 * SDK-matrix package that range must therefore stay inside the SDK range,
 * exactly like dependencies: it is collected here, must be covered by the
 * baseline, must be installed, and is validated against the matrix.
 */
export const DEPENDENCY_SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];

/**
 * Collects every declared package from all dependency sections.
 * Returns { declared, problems } where declared is a null-prototype map of
 * name -> { spec, sections }. A package declared in more than one section with
 * different specifications is a problem: no section may silently shadow another.
 */
export function collectDeclaredDependencies(pkgJson) {
  const declared = Object.create(null);
  const problems = [];
  if (!isPlainObject(pkgJson)) {
    problems.push('package.json must be a JSON object.');
    return { declared, problems };
  }
  for (const field of DEPENDENCY_SECTIONS) {
    const map = pkgJson[field];
    if (map === undefined) {
      continue;
    }
    if (!isPlainObject(map)) {
      problems.push(`package.json "${field}" must be an object of package name to range.`);
      continue;
    }
    for (const [name, spec] of Object.entries(map)) {
      if (typeof spec !== 'string' || spec.trim().length === 0) {
        problems.push(`package.json "${field}.${name}" must be a non-empty string.`);
        continue;
      }
      if (!hasOwn(declared, name)) {
        declared[name] = { spec, sections: [field], specs: { [field]: spec } };
        continue;
      }
      const entry = declared[name];
      entry.sections.push(field);
      entry.specs[field] = spec;
      if (entry.spec !== spec) {
        entry.conflict = true;
      }
    }
  }
  for (const [name, entry] of Object.entries(declared)) {
    if (entry.conflict) {
      const listed = Object.entries(entry.specs)
        .map(([field, spec]) => `${field} "${spec}"`)
        .join(', ');
      problems.push(
        `"${name}" is declared with different specifications: ${listed}.\n` +
          '    Use one specification in every section; otherwise one section silently shadows another.',
      );
    }
  }
  return { declared, problems };
}

/** "name", "@scope/name", "name@range" or "@scope/name@range" -> package name. */
function packageNameFromSelector(selector) {
  const at = selector.startsWith('@') ? selector.indexOf('@', 1) : selector.indexOf('@');
  return at > 0 ? selector.slice(0, at) : selector;
}

/** Yarn resolution path ("**" + "/a", "@s/p/a", "a@1") -> the package it pins. */
function packageNameFromResolutionPath(path) {
  const parts = path.split('/');
  const names = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (part === '' || part === '*' || part === '**') {
      continue;
    }
    if (part.startsWith('@') && i + 1 < parts.length) {
      names.push(`${part}/${parts[i + 1]}`);
      i += 1;
    } else {
      names.push(part);
    }
  }
  return names.length === 0 ? '' : packageNameFromSelector(names[names.length - 1]);
}

/**
 * Collects npm "overrides" and yarn "resolutions" as a flat list of
 * { section, path, name, spec }. Nested npm overrides are walked; "." means the
 * enclosing package itself.
 */
export function collectOverrides(pkgJson) {
  const entries = [];
  const problems = [];
  if (!isPlainObject(pkgJson)) {
    return { entries, problems };
  }

  const walk = (node, path) => {
    for (const [key, value] of Object.entries(node)) {
      if (key === '.') {
        continue; // recorded by the parent
      }
      const here = path.length > 0 ? `${path} > ${key}` : key;
      const name = packageNameFromSelector(key);
      if (typeof value === 'string') {
        entries.push({ section: 'overrides', path: here, name, spec: value });
      } else if (isPlainObject(value)) {
        if (hasOwn(value, '.')) {
          if (typeof value['.'] === 'string') {
            entries.push({ section: 'overrides', path: `${here} > .`, name, spec: value['.'] });
          } else {
            problems.push(`package.json overrides "${here} > ." must be a string.`);
          }
        }
        walk(value, here);
      } else {
        problems.push(`package.json overrides "${here}" must be a string or an object.`);
      }
    }
  };

  if (pkgJson.overrides !== undefined) {
    if (isPlainObject(pkgJson.overrides)) {
      walk(pkgJson.overrides, '');
    } else {
      problems.push('package.json "overrides" must be an object.');
    }
  }
  if (pkgJson.resolutions !== undefined) {
    if (isPlainObject(pkgJson.resolutions)) {
      for (const [path, value] of Object.entries(pkgJson.resolutions)) {
        if (typeof value !== 'string') {
          problems.push(`package.json resolutions "${path}" must be a string.`);
          continue;
        }
        entries.push({ section: 'resolutions', path, name: packageNameFromResolutionPath(path), spec: value });
      }
    } else {
      problems.push('package.json "resolutions" must be an object.');
    }
  }
  return { entries, problems };
}

/**
 * Collects every SDK-matrix package recorded in package-lock.json "packages"
 * (lockfileVersion 2 or 3), at any depth, under its real name (an alias entry
 * records the real name in "name"). Offline and deterministic: this is the
 * installed tree that `npm ci` reproduces.
 */
export function collectLockfileMatrixPackages(lockJson, matrix) {
  const entries = [];
  const problems = [];
  if (!isPlainObject(lockJson) || !isPlainObject(lockJson.packages)) {
    problems.push(
      'package-lock.json has no "packages" map (lockfileVersion 2 or 3 is required), so the installed tree cannot be verified.',
    );
    return { entries, problems };
  }
  const marker = 'node_modules/';
  for (const [key, entry] of Object.entries(lockJson.packages)) {
    if (key === '') {
      continue; // the project itself
    }
    if (!isPlainObject(entry)) {
      problems.push(`package-lock.json packages["${key}"] must be an object.`);
      continue;
    }
    const at = key.lastIndexOf(marker);
    const keyName = at === -1 ? key : key.slice(at + marker.length);
    const name = typeof entry.name === 'string' ? entry.name : keyName;
    if (hasOwn(matrix, name)) {
      entries.push({ key, name, version: entry.version });
    }
  }
  return { entries, problems };
}

/**
 * Validates declared packages, overrides/resolutions and installed-tree
 * (lockfile) entries against the SDK matrix. `semver` is passed in so this
 * module stays dependency-free. Returns a list of problems.
 */
export function validateAgainstMatrix({ declared, overrides, lockEntries, matrix, semver }) {
  const problems = [];

  for (const name of Object.keys(declared).sort()) {
    if (!hasOwn(matrix, name)) {
      continue;
    }
    const { spec, sections } = declared[name];
    const where = sections.join(', ');
    if (semver.validRange(spec) === null) {
      problems.push(`"${name}": package.json range "${spec}" is not a valid semver range (${where}).`);
    } else if (!semver.subset(spec, matrix[name])) {
      problems.push(
        `"${name}": package.json declares ${spec}, which is not contained in the SDK range ${matrix[name]} (${where}).\n` +
          '    An install inside the declared range could resolve outside the SDK contract.',
      );
    }
  }

  for (const { section, path, name, spec } of overrides) {
    if (!hasOwn(matrix, name)) {
      continue;
    }
    let target = spec;
    if (spec.startsWith('$')) {
      const ref = spec.slice(1);
      if (!hasOwn(declared, ref)) {
        problems.push(`"${name}": package.json ${section} "${path}" references ${spec}, which is not a declared dependency.`);
        continue;
      }
      target = declared[ref].spec;
    }
    if (semver.validRange(target) === null) {
      problems.push(
        `"${name}": package.json ${section} "${path}" sets "${target}", which is not a semver range; ` +
          `an SDK-matrix package must stay inside ${matrix[name]}.`,
      );
    } else if (!semver.subset(target, matrix[name])) {
      problems.push(
        `"${name}": package.json ${section} "${path}" sets ${target}, which is not contained in the SDK range ${matrix[name]}.`,
      );
    }
  }

  for (const { key, name, version } of lockEntries) {
    if (typeof version !== 'string' || semver.valid(version) === null) {
      problems.push(
        `"${name}": package-lock.json records ${key} with no verifiable version (${JSON.stringify(version ?? null)}); ` +
          'linked or unversioned SDK-matrix packages cannot be checked.',
      );
    } else if (!semver.satisfies(version, matrix[name])) {
      problems.push(
        `"${name}": package-lock.json records ${key} at ${version}, which does not satisfy the SDK range ${matrix[name]}.`,
      );
    }
  }

  return problems;
}

const NO_UPPER_BOUND_PROBE = '999999999.0.0';

/**
 * A package outside the SDK matrix has no upstream range to fall back on, so
 * its declared range must at least be bounded above ("*", "x", ">=1" are not).
 * `expo` itself must also stay inside the SDK major the baseline records.
 * Returns null or a problem for a semver range; non-semver specifications are
 * reported separately by the callers.
 */
export function excludedRangeProblem(name, spec, sdkMajor, semver) {
  if (semver.validRange(spec) === null) {
    return null;
  }
  if (!semver.gtr(NO_UPPER_BOUND_PROBE, spec, { includePrerelease: true })) {
    return (
      `"${name}": package.json declares "${spec}", which has no upper bound.\n` +
      '    A package outside the SDK matrix has no upstream range to fall back on, so its\n' +
      '    range must be bounded (for example ~x.y.z or ^x.y.z).'
    );
  }
  if (name === 'expo' && Number.isInteger(sdkMajor)) {
    const sdkRange = `>=${sdkMajor}.0.0 <${sdkMajor + 1}.0.0-0`;
    if (!semver.subset(spec, sdkRange)) {
      return `"expo": package.json declares "${spec}", which is not contained in SDK ${sdkMajor} (${sdkRange}).`;
    }
  }
  return null;
}

/**
 * Parse JSON while rejecting duplicate object keys at every level.
 *
 * JSON.parse cannot report duplicates because the last value wins. This
 * recursive-descent parser builds the value itself and throws as soon as a key
 * repeats, with the JSON path in the diagnostic. Objects are created with a
 * null prototype so a `__proto__` key cannot mutate the prototype chain.
 *
 * @param {string} text
 * @param {string} label used in error messages
 */
export function parseJsonStrict(text, label = 'JSON') {
  const src = String(text).replace(/^\uFEFF/, '');
  let i = 0;

  const fail = (message) => {
    throw new Error(`${label}: ${message} at position ${i}`);
  };

  const skipWhitespace = () => {
    while (i < src.length && (src[i] === ' ' || src[i] === '\t' || src[i] === '\n' || src[i] === '\r')) {
      i += 1;
    }
  };

  const parseString = () => {
    if (src[i] !== '"') {
      fail('expected a string');
    }
    i += 1;
    let out = '';
    while (i < src.length) {
      const ch = src[i];
      i += 1;
      if (ch === '"') {
        return out;
      }
      if (ch === '\\') {
        if (i >= src.length) {
          fail('unterminated escape');
        }
        const esc = src[i];
        i += 1;
        if (esc === '"' || esc === '\\' || esc === '/') {
          out += esc;
        } else if (esc === 'b') {
          out += '\b';
        } else if (esc === 'f') {
          out += '\f';
        } else if (esc === 'n') {
          out += '\n';
        } else if (esc === 'r') {
          out += '\r';
        } else if (esc === 't') {
          out += '\t';
        } else if (esc === 'u') {
          const hex = src.slice(i, i + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
            fail('invalid unicode escape');
          }
          out += String.fromCharCode(Number.parseInt(hex, 16));
          i += 4;
        } else {
          fail('invalid escape sequence');
        }
      } else {
        if (ch.charCodeAt(0) < 0x20) {
          fail('unescaped control character in string');
        }
        out += ch;
      }
    }
    fail('unterminated string');
  };

  const parseObject = (path) => {
    i += 1; // {
    const obj = Object.create(null);
    const keys = new Set();
    skipWhitespace();
    if (src[i] === '}') {
      i += 1;
      return obj;
    }
    for (;;) {
      skipWhitespace();
      if (src[i] !== '"') {
        fail('expected an object key');
      }
      const key = parseString();
      if (keys.has(key)) {
        fail(`duplicate key "${key}" at ${path}`);
      }
      keys.add(key);
      skipWhitespace();
      if (src[i] !== ':') {
        fail(`expected ":" after key "${key}"`);
      }
      i += 1;
      obj[key] = parseValue(`${path}.${key}`);
      skipWhitespace();
      if (src[i] === ',') {
        i += 1;
        continue;
      }
      if (src[i] === '}') {
        i += 1;
        return obj;
      }
      fail('expected "," or "}"');
    }
  };

  const parseArray = (path) => {
    i += 1; // [
    const arr = [];
    skipWhitespace();
    if (src[i] === ']') {
      i += 1;
      return arr;
    }
    let index = 0;
    for (;;) {
      arr.push(parseValue(`${path}[${index}]`));
      index += 1;
      skipWhitespace();
      if (src[i] === ',') {
        i += 1;
        continue;
      }
      if (src[i] === ']') {
        i += 1;
        return arr;
      }
      fail('expected "," or "]"');
    }
  };

  const parseValue = (path) => {
    skipWhitespace();
    const ch = src[i];
    if (ch === '{') {
      return parseObject(path);
    }
    if (ch === '[') {
      return parseArray(path);
    }
    if (ch === '"') {
      return parseString();
    }
    if (ch === 't' && src.startsWith('true', i)) {
      i += 4;
      return true;
    }
    if (ch === 'f' && src.startsWith('false', i)) {
      i += 5;
      return false;
    }
    if (ch === 'n' && src.startsWith('null', i)) {
      i += 4;
      return null;
    }
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(src.slice(i));
      if (!match) {
        fail('invalid number');
      }
      i += match[0].length;
      return Number(match[0]);
    }
    fail('unexpected token');
  };

  const value = parseValue('$');
  skipWhitespace();
  if (i !== src.length) {
    fail('trailing characters after the JSON value');
  }
  return value;
}
