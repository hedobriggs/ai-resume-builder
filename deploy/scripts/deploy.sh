#!/usr/bin/env bash
# Builds and starts (or updates) the production stack and the monitoring stack, then waits until the app reports
# healthy. Both compose files always go together: they are one Compose project, and running only one of them with
# --remove-orphans would delete the other's containers.
# Usage: deploy/scripts/deploy.sh            # build from the checked-out commit and start
#        deploy/scripts/deploy.sh --no-build # restart with the existing image
set -euo pipefail
cd "$(dirname "$0")/../.."

compose=(docker compose -f deploy/compose.prod.yml -f deploy/compose.monitoring.yml --env-file deploy/.env)

[[ -f deploy/.env ]] || { echo "deploy/.env missing; run deploy/scripts/gen-secrets.sh first." >&2; exit 1; }
if ! grep -q '^GRAFANA_ADMIN_PASSWORD=' deploy/.env; then
  echo "deploy/.env has no monitoring settings yet; run deploy/scripts/gen-secrets.sh to add them." >&2
  exit 1
fi
if grep -Eq '^(CLOUDFLARE_TUNNEL_TOKEN|SMTP_PASS|APP_URL|ALERT_EMAIL_TO|NTFY_URL|GRAFANA_ADMIN_PASSWORD|MONITORING_DB_PASSWORD)=""' deploy/.env; then
  echo "deploy/.env still has empty required values. Required: APP_URL, CLOUDFLARE_TUNNEL_TOKEN, SMTP_PASS," >&2
  echo "ALERT_EMAIL_TO, NTFY_URL, GRAFANA_ADMIN_PASSWORD, MONITORING_DB_PASSWORD." >&2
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
"${compose[@]}" wait ollama_pull >/dev/null || echo "Warning: model download failed; see: ${compose[*]} logs ollama_pull" >&2

"${compose[@]}" wait monitoring_db_init >/dev/null || echo "Warning: monitoring database role setup failed; see: ${compose[*]} logs monitoring_db_init" >&2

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
