#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")/.."
node_modules/.bin/vitest run tests/unit/{useDiary,conflictDiff,conflictDiff.pbt,tfidf,tfidf.pbt}.test.ts
