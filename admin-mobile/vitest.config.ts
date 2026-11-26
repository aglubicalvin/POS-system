import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

// Runs in node against pure modules (src/lib without React Native imports)
// and, for the component tests, against react-native-web so the dashboard
// shell can be renderToString'd without Metro or a device.
//
// `expo-secure-store` is a native module that pulls `react-native` (Flow syntax,
// unparseable outside Metro), so the session adapter is pointed at an in-memory
// stub. The modules under test stay real.
//
// `react-native` is aliased to `react-native-web` so that the .tsx component
// tests can render View/Text/Pressable/Modal/ScrollView to static markup. The
// pure .ts suites never import react-native, so the alias is inert for them.
export default defineConfig({
  resolve: {
    alias: [
      { find: 'expo-secure-store', replacement: fileURLToPath(new URL('./tests/stubs/expo-secure-store.ts', import.meta.url)) },
      { find: 'react-native', replacement: 'react-native-web' },
      { find: /^@\//, replacement: fileURLToPath(new URL('./src/', import.meta.url)) },
    ],
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts', 'tests/**/*.test.tsx'],
    testTimeout: 20_000,
  },
});
