#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
z3 -version
for model in verification/*_z3.py; do
  echo "Checking $model"
  python3 "$model"
done
for model in verification/*.smt2; do
  echo "Checking $model"
  output=$(z3 "$model") || { echo "$output" >&2; exit 1; }
  echo "$output"
  # Ignore model values, but compare every check-sat in order.
  grep -Ex 'sat|unsat|unknown' <<< "$output" | diff -u "$model.expected" -
done
