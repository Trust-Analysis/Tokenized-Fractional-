// Custom rules live in ./eslint-rules and are loaded with `--rulesdir eslint-rules`
// (see the lint scripts in package.json).
module.exports = {
  env: {
    node: true,
    es2021: true,
  },
  extends: [
    'airbnb-base',
    'prettier',
  ],
  parserOptions: {
    ecmaVersion: 2021,
    sourceType: 'module',
  },
  plugins: ['prettier'],
  rules: {
    'prettier/prettier': 'error',
    'import/extensions': ['error', 'ignorePackages'],
    'no-underscore-dangle': 'off',
    'consistent-return': 'warn',
    'radix': 'warn',
    'import/prefer-default-export': 'off',
    'no-await-in-loop': 'warn',
    'no-restricted-syntax': 'warn',
    'no-unused-vars': 'warn',
    // Issue #1261: no silently swallowed errors. An empty catch block is an
    // error; a block holding only an explanatory comment is allowed.
    'no-empty': ['error', { allowEmptyCatch: false }],
    'no-empty-catch-callback': 'error',
  },
  overrides: [
    {
      files: ['**/*.test.js', '__tests__/**/*.js', 'tests/**/*.js'],
      env: {
        jest: true,
      },
      rules: {
        // Tests deliberately swallow rejections when asserting side effects.
        'no-empty-catch-callback': 'off',
      },
    },
    {
      // The rule implementations are CommonJS (loaded via require()).
      files: ['eslint-rules/**/*.js'],
      parserOptions: { sourceType: 'script' },
      rules: { strict: 'off' },
    },
  ],
};
