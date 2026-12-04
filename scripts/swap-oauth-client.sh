#!/usr/bin/env bash
set -euo pipefail

if [ -t 1 ]; then
  GREEN='\033[0;32m'
  YELLOW='\033[0;33m'
  BOLD='\033[1m'
  RESET='\033[0m'
else
  GREEN=''
  YELLOW=''
  BOLD=''
  RESET=''
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

PROJECT="linger"

cleanup_secret() {
  unset NEW_CLIENT_SECRET SECRET_PAYLOAD || true
}
trap cleanup_secret EXIT

while [[ $# -gt 0 ]]; do
  case "$1" in
    --project)
      if [[ $# -lt 2 ]]; then
        echo "--project requires a value" >&2
        exit 1
      fi
      PROJECT="$2"
      shift 2
      ;;
    --project=*)
      PROJECT="${1#*=}"
      shift
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

case "$PROJECT" in
  linger)
    BRANCH="main"
    WORKER_CONFIG="workers/s3-workflows/wrangler.jsonc"
    WORKER_NAME="linger-s3-workflows"
    ;;
  linger-staging)
    BRANCH="staging"
    WORKER_CONFIG="workers/s3-workflows/wrangler.staging.jsonc"
    WORKER_NAME="linger-s3-workflows-staging"
    ;;
  *)
    echo "Unknown project '$PROJECT' (expected 'linger' or 'linger-staging')" >&2
    exit 1
    ;;
esac

if [[ ! -f "$REPO_ROOT/$WORKER_CONFIG" ]]; then
  echo "Worker config not found: $REPO_ROOT/$WORKER_CONFIG" >&2
  exit 1
fi

json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  printf '%s' "$s"
}

printf "\n${BOLD}Swap Google OAuth client for Cloudflare Pages project (%s) and Worker (%s)${RESET}\n" "$PROJECT" "$WORKER_NAME"
printf "${YELLOW}This rotates GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET only — SESSION_DOMAIN is left untouched.${RESET}\n"
printf "Use this once the incoming GCP project/client is already Google-verified and tested on staging.\n\n"

read -rp "New GOOGLE_CLIENT_ID: " NEW_CLIENT_ID
if [[ -z "$NEW_CLIENT_ID" ]]; then
  echo "Client ID cannot be empty" >&2
  exit 1
fi

read -rsp "New GOOGLE_CLIENT_SECRET: " NEW_CLIENT_SECRET
printf "\n"
if [[ -z "$NEW_CLIENT_SECRET" ]]; then
  echo "Client secret cannot be empty" >&2
  exit 1
fi

printf "\nAbout to set secrets on Pages project ${BOLD}%s${RESET} and Worker ${BOLD}%s${RESET}, and redeploy branch ${BOLD}%s${RESET}.\n" "$PROJECT" "$WORKER_NAME" "$BRANCH"
read -rp "Continue? [y/N] " CONFIRM
if [[ "$CONFIRM" != "y" && "$CONFIRM" != "Y" ]]; then
  echo "Aborted."
  exit 1
fi

trap 'printf "\n${YELLOW}WARNING: the swap did not complete cleanly — verify GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET on both Pages (%s) and Worker (%s) before the next deploy (a mismatched pair will break sign-in).${RESET}\n" "$PROJECT" "$WORKER_NAME" >&2' ERR

# Bulk upload so both secrets land in a single API call instead of two
# sequential `secret put` calls, which would otherwise leave a window
# where GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET belong to different clients.
SECRET_PAYLOAD="$(printf '{"GOOGLE_CLIENT_ID":"%s","GOOGLE_CLIENT_SECRET":"%s"}' \
  "$(json_escape "$NEW_CLIENT_ID")" "$(json_escape "$NEW_CLIENT_SECRET")")"
unset NEW_CLIENT_SECRET

printf '%s' "$SECRET_PAYLOAD" | npx wrangler pages secret bulk --project-name="$PROJECT"
printf '%s' "$SECRET_PAYLOAD" | npx wrangler secret bulk --config "$REPO_ROOT/$WORKER_CONFIG"
unset SECRET_PAYLOAD
trap - ERR

printf "\n${GREEN}Secrets updated on Pages (%s) and Worker (%s).${RESET}\n" "$PROJECT" "$WORKER_NAME"

CURRENT_BRANCH="$(git -C "$REPO_ROOT" rev-parse --abbrev-ref HEAD 2>/dev/null || echo "")"
DIRTY="$(git -C "$REPO_ROOT" status --porcelain 2>/dev/null || echo "")"

if [[ -n "$DIRTY" ]]; then
  printf "${YELLOW}Warning: working tree has uncommitted changes — a redeploy now would ship them to %s.${RESET}\n" "$PROJECT"
fi
if [[ "$CURRENT_BRANCH" != "$BRANCH" ]]; then
  printf "${YELLOW}Warning: current branch is '%s', not '%s' — a redeploy now would ship '%s' tagged as '%s'.${RESET}\n" "$CURRENT_BRANCH" "$BRANCH" "$CURRENT_BRANCH" "$BRANCH"
fi

read -rp "Redeploy now so the live deployment picks up the new secrets? [y/N] " REDEPLOY
if [[ "$REDEPLOY" == "y" || "$REDEPLOY" == "Y" ]]; then
  (cd "$REPO_ROOT" && npm run build)
  if [[ "$PROJECT" == "linger-staging" ]]; then
    bash "$SCRIPT_DIR/deploy-pages-staging.sh"
  else
    if ! grep -q '^name = "linger"$' "$REPO_ROOT/wrangler.toml"; then
      echo "Refusing to deploy production: $REPO_ROOT/wrangler.toml is not configured for 'linger'" >&2
      exit 1
    fi
    (cd "$REPO_ROOT" && npx wrangler pages deploy dist --project-name="$PROJECT" --branch="$BRANCH")
  fi
  printf "\n${GREEN}${BOLD}Swap complete — %s is now serving the new OAuth client.${RESET}\n" "$PROJECT"
else
  printf "\n${YELLOW}Secrets are set but the live deployment hasn't picked them up yet — redeploy before relying on the swap.${RESET}\n"
fi
