#!/usr/bin/env sh
# Installs the git hooks of lefthook.yml. Run by `bun install` through the
# `prepare` script. Skipped outside a git checkout (Docker builds) and when
# devDependencies are not installed (production installs).
git rev-parse --git-dir >/dev/null 2>&1 || exit 0
[ -x node_modules/.bin/lefthook ] || exit 0
node_modules/.bin/lefthook install ||
  echo "warning: lefthook could not install the git hooks; run 'bunx lefthook install' to see why." >&2
