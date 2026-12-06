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

/**
 * Returns null when the reason is acceptable, otherwise a short diagnostic.
 * A reason must be a string, non-empty after trimming, long enough to say
 * something, and not the generic fallback.
 */
export function validateExclusionReason(reason) {
  if (typeof reason !== 'string') {
    return 'must be a string';
  }
  const trimmed = reason.trim();
  if (trimmed.length === 0) {
    return 'must not be empty';
  }
  if (trimmed.length < MIN_REASON_LENGTH) {
    return `must be at least ${MIN_REASON_LENGTH} characters`;
  }
  if (GENERIC_REASONS.has(trimmed)) {
    return 'must be specific, not the generic fallback';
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
