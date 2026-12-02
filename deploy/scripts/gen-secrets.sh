#!/usr/bin/env bash
# Creates deploy/.env from deploy/.env.example and fills every generated secret.
# Refuses to overwrite an existing deploy/.env, so it can't rotate secrets by accident.
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ -e .env ]]; then
  echo "deploy/.env already exists; not overwriting it." >&2
  exit 1
fi

umask 077
cp .env.example .env
for name in AUTH_SECRET ENCRYPTION_SECRET POSTGRES_PASSWORD REDIS_PASSWORD CRON_SECRET; do
  value="$(openssl rand -hex 32)"
  sed -i "s|^${name}=\"\"|${name}=\"${value}\"|" .env
done
chmod 600 .env

echo "Created deploy/.env (mode 600) with fresh secrets."
echo "Now edit it and fill in: APP_URL, CLOUDFLARE_TUNNEL_TOKEN, SMTP_USER, SMTP_PASS, SMTP_FROM."
echo "Save a copy of deploy/.env in your password manager."
