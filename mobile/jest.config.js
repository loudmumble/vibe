/**
 * Jest config for the mobile transport contract tests. Uses ts-jest in a Node environment:
 * the transport's only native imports (react-native-sse, the secure-keystore identity) are
 * mocked in the test, and the connection store is plain zustand — so the contract is verified
 * without the Expo/React-Native runtime.
 */
module.exports = {
  testEnvironment: 'node',
  testMatch: ['**/__tests__/**/*.test.ts?(x)'],
  transform: {
    '^.+\\.tsx?$': [
      'ts-jest',
      { isolatedModules: true, tsconfig: { strict: true, esModuleInterop: true, jsx: 'react-jsx' } },
    ],
  },
};
