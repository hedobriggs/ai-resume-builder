#!/usr/bin/env bash
# Builds and starts (or updates) the production stack, then waits until the app reports healthy.
# Usage: deploy/scripts/deploy.sh            # build from the checked-out commit and start
#        deploy/scripts/deploy.sh --no-build # restart with the existing image
set -euo pipefail
cd "$(dirname "$0")/../.."

compose=(docker compose -f deploy/compose.prod.yml --env-file deploy/.env)

[[ -f deploy/.env ]] || { echo "deploy/.env missing; run deploy/scripts/gen-secrets.sh first." >&2; exit 1; }
if grep -Eq '^(CLOUDFLARE_TUNNEL_TOKEN|SMTP_PASS|APP_URL)=""' deploy/.env; then
  echo "deploy/.env still has empty required values (APP_URL, CLOUDFLARE_TUNNEL_TOKEN or SMTP_PASS)." >&2
  exit 1
fi

"${compose[@]}" config --quiet

if [[ "${1:-}" != "--no-build" ]]; then
  export APP_TAG="$(git rev-parse --short HEAD)"
  sed -i "s|^APP_TAG=.*|APP_TAG=\"${APP_TAG}\"|" deploy/.env
  "${compose[@]}" build app
fi

"${compose[@]}" up -d --remove-orphans
echo "Downloading AI models (first run takes a while; later runs skip models already present)..."
"${compose[@]}" wait ollama_pull >/dev/null || echo "Warning: model download failed; see: docker compose -f deploy/compose.prod.yml logs ollama_pull" >&2

echo "Waiting for the app to report healthy..."
for _ in $(seq 1 60); do
  status="$(docker inspect -f '{{.State.Health.Status}}' "$("${compose[@]}" ps -q app)" 2>/dev/null || true)"
  if [[ "$status" == "healthy" ]]; then
    echo "App is healthy."
    curl -fsS http://127.0.0.1:3000/api/health && echo
    "${compose[@]}" ps
    exit 0
  fi
  sleep 5
done

echo "App did not become healthy within 5 minutes. Recent logs:" >&2
"${compose[@]}" logs --tail 100 app >&2
exit 1
