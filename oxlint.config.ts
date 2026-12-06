// Read by Bun's built-in linter (`bun run lint`, scripts/lint.ts).
//
// Vendored anti-slop rules (tools/oxlint/anti-slop, see its UPSTREAM.md). A
// rule is 'error' once the repo has no findings left for it; the rest stay
// 'warn' until their cleanup lands, and move to ANTI_SLOP_ERROR then.
const ANTI_SLOP_ERROR = [
  'no-module-mocking',
  'no-reduce-accumulator-copy',
  'no-reflect-apply',
  'no-reflect-get',
  'no-shape-in-symbol-names',
  'no-unknown-type-aliases',
  'no-widen-then-assert',
];
const ANTI_SLOP_WARN = [
  'no-array-filter-map',
  'no-chained-type-assertions',
  'no-conditional-empty-object-spread',
  'no-known-value-widening',
  'no-object-parameters',
  'no-runtime-typeof',
  'no-unknown-parameters',
  'no-unknown-returns',
  'no-unsafe-dictionary-type',
  'require-safety-comment-for-type-assertion',
];
// Off on purpose: no formatter owns blank lines in this repo.
const ANTI_SLOP_OFF = ['require-readable-spacing'];
const severity = (rules: string[], level: 'warn' | 'error' | 'off') =>
  Object.fromEntries(rules.map((rule) => [`anti-slop/${rule}`, level]));

export default {
  categories: {
    correctness: 'error',
    suspicious: 'warn',
    perf: 'warn',
    pedantic: 'off',
    style: 'off',
    nursery: 'off',
  },
  plugins: ['typescript', 'import', 'oxc'],
  jsPlugins: [{ name: 'anti-slop', specifier: './tools/oxlint/anti-slop/index.ts' }],
  ignorePatterns: ['dist/**', 'node_modules/**', 'tools/oxlint/anti-slop/**'],
  rules: {
    ...severity(ANTI_SLOP_ERROR, 'error'),
    ...severity(ANTI_SLOP_WARN, 'warn'),
    ...severity(ANTI_SLOP_OFF, 'off'),
    // Cloud steps run one after another on purpose (one droplet, one kubectl
    // apply, one wait at a time), so an await inside a loop is the norm here.
    'no-await-in-loop': 'off',
    'no-shadow': 'off',
    'no-unused-vars': 'error',
  },
};
