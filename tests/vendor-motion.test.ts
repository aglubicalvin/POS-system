import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * The till serves motion (the framework-free build of Framer Motion) from
 * src/ui/static/vendor/, because it has no build step. The copy must be the exact
 * file of the version in package.json, with its licence beside it.
 */
describe('vendored motion', () => {
  it('is byte-for-byte the pinned package build, with its MIT licence', () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
    expect(pkg.devDependencies.motion).toBe('15.0.3');
    expect(JSON.parse(readFileSync('node_modules/motion/package.json', 'utf8')).version).toBe('15.0.3');
    expect(readFileSync('src/ui/static/vendor/motion.js').equals(readFileSync('node_modules/motion/dist/motion.js'))).toBe(true);
    expect(readFileSync('src/ui/static/vendor/motion.LICENSE.txt', 'utf8')).toContain('The MIT License');
  });
});
