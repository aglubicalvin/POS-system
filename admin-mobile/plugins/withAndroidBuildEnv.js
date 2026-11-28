/**
 * Repository-controlled Android build environment.
 *
 * `expo prebuild` regenerates `android/` from scratch, and `android/` is
 * git-ignored. Any property written into `android/gradle.properties` by hand is
 * therefore lost on the next prebuild. This plugin re-injects the properties on
 * every prebuild so a clean checkout builds without manual edits.
 *
 * The two CMake properties are read by Expo's own Gradle plugin
 * (`ExpoRootProjectPlugin.kt` in `expo-modules-autolinking`):
 *
 *   - `android.cmakeVersion`                -> `externalNativeBuild.cmake.version`
 *                                              for every Android module.
 *   - `expo.android.cmakeObjectPathMax`     -> `-DCMAKE_OBJECT_PATH_MAX=<n>` in
 *                                              every module's CMake arguments.
 *
 * Why they are needed on Windows: the SDK's bundled CMake 3.22.1 + Ninja 1.10.2
 * cannot handle the ~332-character autolinked gesture-handler codegen object
 * path. CMake >= 3.27 hashes object file names once `CMAKE_OBJECT_PATH_MAX` is
 * exceeded, which shortens the path. CMake 3.31.6 is the version installed via
 * `sdkmanager "cmake;3.31.6"` (see `docs/android-build.md`); the build machine
 * must have it installed, this plugin only selects it.
 *
 * The socket/connection timeouts are plain Gradle properties. They exist because
 * the first build downloads the large React Native AARs (react-android ~288 MB,
 * hermes-android ~118 MB) through a redirect to repo.reactnative.dev, which
 * regularly exceeds Gradle's 30-second default.
 *
 * @param {import('@expo/config-types').ExpoConfig} config
 * @param {{ cmakeVersion?: string, cmakeObjectPathMax?: number|string,
 *           httpTimeoutMs?: number|string, timeouts?: boolean }} [props]
 * @returns {import('@expo/config-types').ExpoConfig}
 */
const { withGradleProperties } = require('@expo/config-plugins');

const DEFAULTS = {
  cmakeVersion: '3.31.6',
  cmakeObjectPathMax: 200,
  httpTimeoutMs: 600000,
  timeouts: true,
};

/**
 * Insert or replace a Gradle property, preserving its position and removing any
 * duplicates. Keeps the generated file stable across repeated prebuilds.
 */
function upsertProperty(items, key, value) {
  const next = { type: 'property', key, value: String(value) };
  const index = items.findIndex((item) => item.type === 'property' && item.key === key);
  if (index === -1) {
    items.push(next);
    return items;
  }
  items[index] = next;
  for (let i = items.length - 1; i > index; i -= 1) {
    if (items[i].type === 'property' && items[i].key === key) {
      items.splice(i, 1);
    }
  }
  return items;
}

function withAndroidBuildEnv(config, props = {}) {
  const cmakeVersion = props.cmakeVersion ?? DEFAULTS.cmakeVersion;
  const cmakeObjectPathMax = props.cmakeObjectPathMax ?? DEFAULTS.cmakeObjectPathMax;
  const httpTimeoutMs = props.httpTimeoutMs ?? DEFAULTS.httpTimeoutMs;
  const timeouts = props.timeouts ?? DEFAULTS.timeouts;

  return withGradleProperties(config, (cfg) => {
    const items = Array.isArray(cfg.modResults) ? cfg.modResults : [];

    upsertProperty(items, 'android.cmakeVersion', cmakeVersion);
    upsertProperty(items, 'expo.android.cmakeObjectPathMax', cmakeObjectPathMax);

    if (timeouts) {
      upsertProperty(
        items,
        'systemProp.org.gradle.internal.http.socketTimeout',
        httpTimeoutMs,
      );
      upsertProperty(
        items,
        'systemProp.org.gradle.internal.http.connectionTimeout',
        httpTimeoutMs,
      );
    }

    cfg.modResults = items;
    return cfg;
  });
}

module.exports = withAndroidBuildEnv;
module.exports.DEFAULTS = DEFAULTS;
