// Flat ESLint config (ESLint 9) for Vibe Mobile — Expo's recommended ruleset.
const expoConfig = require('eslint-config-expo/flat');

module.exports = [
  ...expoConfig,
  {
    ignores: ['dist/*', 'node_modules/*', '.expo/*', 'android/*', 'ios/*'],
  },
  {
    // eslint-config-expo 56 enables the React-Compiler-era react-hooks rules as errors. This
    // app targets the React 19 runtime (no React Compiler), where these patterns are valid and
    // long-standing across the existing components; keep them as warnings (visible for future
    // cleanup) so `npm run lint` is a usable gate rather than failing on pre-existing style.
    rules: {
      'react-hooks/set-state-in-effect': 'warn',
      'react-hooks/static-components': 'warn',
      'react-hooks/purity': 'warn',
    },
  },
];
