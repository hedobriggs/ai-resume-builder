#!/usr/bin/env bash
# Creates deploy/.env from deploy/.env.example and fills every generated secret.
# If deploy/.env already exists, it is never overwritten and no existing value is changed: settings added to
# .env.example since (for example the monitoring ones) are appended, and only secrets that are still empty are filled.
set -euo pipefail
cd "$(dirname "$0")/.."

generated=(AUTH_SECRET ENCRYPTION_SECRET POSTGRES_PASSWORD REDIS_PASSWORD CRON_SECRET GRAFANA_ADMIN_PASSWORD
  MONITORING_DB_PASSWORD)
umask 077

if [[ -e .env ]]; then
  mode=update
  added=()
  while IFS= read -r line; do
    [[ "$line" =~ ^([A-Z0-9_]+)= ]] || continue
    name="${BASH_REMATCH[1]}"
    if ! grep -q "^${name}=" .env; then
      [[ ${#added[@]} -eq 0 ]] && printf '\n# --- Added by gen-secrets.sh on %s ---\n' "$(date -u +%F)" >> .env
      echo "$line" >> .env
      added+=("$name")
    fi
  done < .env.example
else
  mode=create
  cp .env.example .env
fi

filled=()
for name in "${generated[@]}"; do
  if grep -q "^${name}=\"\"" .env; then
    sed -i "s|^${name}=\"\"|${name}=\"$(openssl rand -hex 32)\"|" .env
    filled+=("$name")
  fi
done
if grep -q '^NTFY_URL=""' .env; then
  sed -i "s|^NTFY_URL=\"\"|NTFY_URL=\"https://ntfy.sh/ai-resume-alerts-$(openssl rand -hex 12)\"|" .env
  filled+=(NTFY_URL)
fi
chmod 600 .env

if [[ $mode == create ]]; then
  echo "Created deploy/.env (mode 600) with fresh secrets."
  echo "Now edit it and fill in: APP_URL, CLOUDFLARE_TUNNEL_TOKEN, SMTP_USER, SMTP_PASS, SMTP_FROM, GRAFANA_URL,"
  echo "ALERT_EMAIL_TO, and optionally DEADMANS_SWITCH_URL."
else
  echo "deploy/.env already existed; existing values were left alone."
  [[ ${#added[@]} -gt 0 ]] && echo "Added new settings: ${added[*]}"
  [[ ${#filled[@]} -gt 0 ]] && echo "Generated: ${filled[*]}"
  echo "Check GRAFANA_URL and ALERT_EMAIL_TO, and DEADMANS_SWITCH_URL if you use one."
fi
echo "Save a copy of deploy/.env in your password manager."
