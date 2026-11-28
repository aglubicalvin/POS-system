# Android build (Business Store Admin)

This document describes how the `admin-mobile` Android release APK is built and
verified. It covers only steps that were run against this repository.

- Application ID: `io.github.aglubicalvin.adminmobile` (set in `admin-mobile/app.json`
  under `expo.android.package`; iOS is not changed).
- Native build settings are applied by the config plugin
  `admin-mobile/plugins/withAndroidBuildEnv.js` on every `expo prebuild`.

## Environment requirements

| Requirement | Verified version / note |
|---|---|
| Node.js | v26.3.1 (local run). CI uses Node 24. |
| npm | Installed with Node. Use `npm ci` for installs. |
| JDK | OpenJDK 21.0.12 (local run). |
| Android SDK | `ANDROID_HOME` pointing at the SDK (local: `C:\Users\<user>\AppData\Local\Android\Sdk`). |
| Build tools | 37.0.0 (`aapt2`, `apksigner`). 36.0.0 is also installed locally. |
| Android NDK | 27.1.12297006 (installed under `$ANDROID_HOME/ndk`). |
| CMake | **3.31.6**, required. Install with `sdkmanager "cmake;3.31.6"`. |
| Gradle | Use the generated wrapper (`android/gradlew`, Gradle 9.4.1). Do not install Gradle separately. |

Install CMake 3.31.6 once:

```bash
sdkmanager "cmake;3.31.6"
```

The plugin sets `android.cmakeVersion=3.31.6` in `gradle.properties`, so Gradle
selects this version. The SDK's older CMake 3.22.1 may also be installed; it is not
used by this project.

## Build commands

Run from `admin-mobile/`.

1. Install dependencies (lockfile-exact):

   ```bash
   npm ci --no-audit --no-fund
   ```

2. Validate the Expo configuration and confirm the Android package:

   ```bash
   npx expo config --type public
   ```

   The output should contain `package: 'io.github.aglubicalvin.adminmobile'`.

3. Generate the native Android project (re-runnable; the plugin is idempotent):

   ```bash
   npx expo prebuild --platform android --no-install
   ```

   Prebuild also rewrites the `android` and `ios` scripts in `package.json` to
   `expo run:android` / `expo run:ios`. Restore only those two script entries
   before committing; see "Known side effects" below for why they must not be
   reverted with `git checkout -- package.json`.

4. Build the debug APK:

   ```bash
   cd android
   ./gradlew assembleDebug
   ```

   After this step the shell is in `admin-mobile/android`.

5. Build the standalone release APK. Run this from `admin-mobile/android`, the
   directory step 4 left you in. From `admin-mobile/` enter it with `cd android`;
   from the repository root use `cd admin-mobile/android`:

   ```bash
   ./gradlew assembleRelease
   ```

   The release build in this repository is signed with the Android debug
   certificate. It is for internal verification only. Do not distribute it, and
   do not generate production signing keys as part of this build.

6. Verify the resulting APK. Run this from `admin-mobile/android`, the same
   directory:

   ```bash
   BT="$ANDROID_HOME/build-tools/37.0.0"
   APK=app/build/outputs/apk/release/app-release.apk
   "$BT/aapt2" dump badging "$APK" | grep -E "^package"
   "$BT/apksigner" verify --print-certs "$APK"
   sha256sum "$APK"
   ```

   Expected: `package: name='io.github.aglubicalvin.adminmobile'`, and the v2
   signature verifies.

## Verified results

- Short-path checkout (`C:\pr6-clean`): release build succeeded
  (`BUILD SUCCESSFUL`, about 1h 21m).
- Resulting APK: `io.github.aglubicalvin.adminmobile`, versionName 1.0.0,
  minSdk 24, targetSdk 36, native code arm64-v8a / armeabi-v7a / x86 / x86_64,
  v2 signature verified.
- The APK is not committed to the repository.

## Windows-specific requirements

### The long-path failure

A release build in a long checkout path (`C:\Users\<user>\AppData\Local\Temp\pr6-clean`)
failed after **3h 46m** in `:app:buildCMakeRelWithDebInfo[arm64-v8a]`:

```
ninja: error: Stat(rngesturehandler_codegen_autolinked_build/CMakeFiles/
react_codegen_rngesturehandler_codegen.dir/C_/Users/<user>/AppData/Local/Temp/
pr6-clean/admin-mobile/node_modules/react-native-gesture-handler/shared/shadowNodes/
react/renderer/components/rngesturehandler_codegen/RNGestureHandlerDetectorShadowNode.cpp.o):
Filename longer than 260 characters
```

- The failing object path is 304 characters; Windows `MAX_PATH` is 260.
- Windows long-path support (`LongPathsEnabled`) is **disabled** (`0`) on the
  build machine, so the Win32 path limit applies.
- The full log is kept outside the repository, alongside the build evidence
  (`logs/phase8-clean-gradle-release-retry.log` relative to that evidence directory).

### CMake versions

The project uses CMake 3.31.6 (set by the plugin). An earlier attempt with CMake
3.22.1 was not carried to completion as a verified configuration, so this document does
not claim a specific failure mode for it. Only 3.31.6 is documented and tested.

### Why `expo.android.cmakeObjectPathMax=200` is set

The plugin writes `expo.android.cmakeObjectPathMax=200` to `gradle.properties`,
which becomes `-DCMAKE_OBJECT_PATH_MAX=200`. This is intended to shorten generated
object paths on Windows. The short-path build that produced the verified APK used this
setting. The effect of removing it on long paths was not separately tested.

### Short and long checkout paths

- **Tested:** a short checkout path, such as `C:\pr6-clean`. The release build succeeded.
- **Not supported:** long checkout paths such as `C:\Users\<user>\AppData\Local\Temp\...`.
  These failed after 3h 46m in the tested configuration. Do not claim that arbitrary
  Windows paths work; only the short-path layout was verified.

Recommended checkout location: a short directory directly under the drive root
(for example `C:\pr6`).

## Known side effects

- `expo prebuild` rewrites `package.json` `android` / `ios` scripts to
  `expo run:android` / `expo run:ios`. The Expo CLI does this unconditionally
  (`updatePkgScripts`); no prebuild flag disables it. Revert only those two script
  entries before committing. Do not run `git checkout -- package.json`: that would
  also discard the `@expo/config-plugins` dependency this project depends on.
- The `android/` and `ios/` directories are generated. Do not commit them.
