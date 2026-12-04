#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STAGING_TOML="$REPO_ROOT/wrangler.staging.toml"
DIST_DIR="$REPO_ROOT/dist"

if [[ ! -f "$STAGING_TOML" ]] || ! grep -q '^name = "linger-staging"$' "$STAGING_TOML"; then
  echo "Staging config missing or invalid: $STAGING_TOML (expected name = \"linger-staging\")" >&2
  exit 1
fi

if [[ ! -d "$DIST_DIR" ]]; then
  echo "Build output directory missing: $DIST_DIR (run 'npm run build' first)" >&2
  exit 1
fi

STAGING_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "$STAGING_DIR"
}
trap cleanup EXIT

cp "$STAGING_TOML" "$STAGING_DIR/wrangler.toml"

for item in dist functions src node_modules package.json tsconfig.json tsconfig.functions.json tsconfig.app.json; do
  if [[ -e "$REPO_ROOT/$item" ]]; then
    ln -s "$REPO_ROOT/$item" "$STAGING_DIR/$item"
  fi
done

HAS_COMMIT_HASH=false
HAS_COMMIT_DIRTY=false
for arg in "$@"; do
  case "$arg" in
    --commit-hash|--commit-hash=*) HAS_COMMIT_HASH=true ;;
    --commit-dirty|--commit-dirty=*) HAS_COMMIT_DIRTY=true ;;
  esac
done

DEPLOY_ARGS=(
  pages deploy dist
  --project-name=linger-staging
  --branch=staging
)

if git -C "$REPO_ROOT" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  if [[ "$HAS_COMMIT_HASH" == false ]]; then
    COMMIT_SHA="$(git -C "$REPO_ROOT" rev-parse HEAD 2>/dev/null || true)"
    if [[ -n "$COMMIT_SHA" ]]; then
      DEPLOY_ARGS+=(--commit-hash="$COMMIT_SHA")
    fi
  fi
  if [[ "$HAS_COMMIT_DIRTY" == false ]]; then
    if [[ -n "$(git -C "$REPO_ROOT" status --porcelain 2>/dev/null || true)" ]]; then
      DEPLOY_ARGS+=(--commit-dirty=true)
    else
      DEPLOY_ARGS+=(--commit-dirty=false)
    fi
  fi
fi

cd "$STAGING_DIR"
if [[ -n "${WRANGLER_BIN:-}" ]]; then
  "$WRANGLER_BIN" "${DEPLOY_ARGS[@]}" "$@"
else
  npx --no-install wrangler "${DEPLOY_ARGS[@]}" "$@"
fi
