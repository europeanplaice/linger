#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
lean --version
for source in verification/*.lean; do
  echo "Checking $source"
  # Reject explicit assumptions, including declarations with modifiers.
  if grep -nE '\b(axiom|axioms|sorry|admit)\b' "$source" | grep -vE '^[0-9]+:[[:space:]]*#print axioms '; then
    echo "Unexpected assumption or incomplete proof in $source" >&2
    exit 1
  fi
  lean -DwarningAsError=true "$source"
done
