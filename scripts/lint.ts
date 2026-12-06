// Runs Bun's built-in linter (`bun lint`, Bun 1.4.6 canary and newer) with the
// repository's flags. It reads oxlint.config.ts, anti-slop plugin included.
//
//   bun scripts/lint.ts .          every file
//   bun scripts/lint.ts a.ts b.ts  only these files (the pre-commit hook)
//
// Hooks call this file instead of `bun lint`: a Bun without the lint command
// would treat `bun lint` as `bun run lint`, and the `lint` script calls this.

const MIN_BUN = '1.4.6';
if (Bun.semver.order(Bun.version, MIN_BUN) < 0) {
  console.error(`bun lint needs Bun ${MIN_BUN} or newer (canary), this is ${Bun.version}. Install it with: bun upgrade --canary`);
  process.exit(1);
}

const run = Bun.spawnSync([process.execPath, 'lint', '--no-script', '--disable-nested-config', ...Bun.argv.slice(2)], {
  stdio: ['inherit', 'inherit', 'inherit'],
});
process.exit(run.exitCode ?? 1);
