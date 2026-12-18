#!/bin/sh
# Creates or updates the read-only "monitoring" role. Idempotent; runs on every deploy.
#   - pg_monitor: database health statistics for postgres-exporter.
#   - SELECT on a few columns only, for Grafana's login, sign-up and AI-usage panels. No resume content, no emails,
#     no password hashes, no session tokens.
set -eu
: "${MONITORING_DB_PASSWORD:?MONITORING_DB_PASSWORD is not set}"

until pg_isready -q; do sleep 2; done

psql -v ON_ERROR_STOP=1 -q -v pw="$MONITORING_DB_PASSWORD" <<'SQL'
SELECT format('CREATE ROLE monitoring LOGIN PASSWORD %L', :'pw')
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'monitoring') \gexec
SELECT format('ALTER ROLE monitoring WITH LOGIN PASSWORD %L CONNECTION LIMIT 5', :'pw') \gexec
ALTER ROLE monitoring SET default_transaction_read_only = on;
ALTER ROLE monitoring SET statement_timeout = '15s';
GRANT pg_monitor TO monitoring;
GRANT CONNECT ON DATABASE resume TO monitoring;
GRANT USAGE ON SCHEMA public TO monitoring;
GRANT SELECT (id, user_id, ip_address, user_agent, created_at, expires_at) ON public.session TO monitoring;
GRANT SELECT (id, created_at, last_active_at, email_verified, two_factor_enabled, banned, is_anonymous) ON public."user" TO monitoring;
GRANT SELECT (id, user_id, action, provider, model, created_at) ON public.ai_request TO monitoring;
SQL

echo "monitoring role ready"
