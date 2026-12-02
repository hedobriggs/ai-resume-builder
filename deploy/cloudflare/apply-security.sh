#!/usr/bin/env bash
# Applies the Cloudflare edge security for the site: WAF custom rules, a login rate limit, and TLS settings.
# Written for the Cloudflare Free plan (5 custom rules, 1 rate-limiting rule with a 10-second window).
# Re-running replaces the rules with the ones below, so this file is the source of truth.
#
# Needs an API token (My Profile > API Tokens > Create Custom Token) scoped to your zone only, with:
#   Zone > Zone WAF > Edit, Zone > Zone Settings > Edit, Zone > Zone > Read
# Usage (run anywhere with curl and jq, e.g. the server):
#   CF_API_TOKEN=... CF_ZONE_NAME=example.co.uk deploy/cloudflare/apply-security.sh
set -euo pipefail
: "${CF_API_TOKEN:?Set CF_API_TOKEN}"
: "${CF_ZONE_NAME:?Set CF_ZONE_NAME to your domain, e.g. example.co.uk}"
command -v jq >/dev/null || { echo "Install jq first (sudo apt install jq)." >&2; exit 1; }

api() {
  local method=$1 path=$2 body=${3:-}
  local out
  out=$(curl -sS -X "$method" "https://api.cloudflare.com/client/v4$path" \
    -H "Authorization: Bearer $CF_API_TOKEN" -H "Content-Type: application/json" ${body:+--data "$body"})
  if [[ "$(jq -r .success <<<"$out")" != "true" ]]; then
    echo "Cloudflare API error on $method $path:" >&2; jq . <<<"$out" >&2; exit 1
  fi
  printf '%s' "$out"
}

zone_id=$(api GET "/zones?name=$CF_ZONE_NAME" | jq -r '.result[0].id // empty')
[[ -n "$zone_id" ]] || { echo "Zone $CF_ZONE_NAME not found for this token." >&2; exit 1; }
echo "Zone: $CF_ZONE_NAME ($zone_id)"

echo "Setting TLS and HTTPS options..."
api PATCH "/zones/$zone_id/settings/always_use_https" '{"value":"on"}' >/dev/null
api PATCH "/zones/$zone_id/settings/min_tls_version" '{"value":"1.2"}' >/dev/null
api PATCH "/zones/$zone_id/settings/tls_1_3" '{"value":"on"}' >/dev/null
api PATCH "/zones/$zone_id/settings/automatic_https_rewrites" '{"value":"on"}' >/dev/null
api PATCH "/zones/$zone_id/settings/security_level" '{"value":"medium"}' >/dev/null
api PATCH "/zones/$zone_id/settings/browser_check" '{"value":"on"}' >/dev/null

echo "Applying WAF custom rules..."
custom_rules=$(jq -n '{rules: [
  {
    description: "Block internal endpoints from the internet",
    expression: "starts_with(http.request.uri.path, \"/api/internal\")",
    action: "block"
  },
  {
    description: "Block common vulnerability-scanner paths",
    expression: "(http.request.uri.path contains \"/wp-\") or (http.request.uri.path contains \"/.env\") or (http.request.uri.path contains \"/.git\") or (http.request.uri.path contains \"xmlrpc.php\") or (http.request.uri.path contains \"phpmyadmin\") or ends_with(http.request.uri.path, \".php\")",
    action: "block"
  },
  {
    description: "Challenge non-browser clients on sign-in and sign-up",
    expression: "starts_with(http.request.uri.path, \"/api/auth/\") and http.request.method eq \"POST\" and not cf.client.bot and (http.user_agent eq \"\" or lower(http.user_agent) contains \"curl\" or lower(http.user_agent) contains \"python-requests\" or lower(http.user_agent) contains \"go-http-client\")",
    action: "managed_challenge"
  },
  {
    description: "Only allow normal HTTP methods",
    expression: "not http.request.method in {\"GET\" \"HEAD\" \"POST\" \"PUT\" \"PATCH\" \"DELETE\" \"OPTIONS\"}",
    action: "block"
  }
]}')
api PUT "/zones/$zone_id/rulesets/phases/http_request_firewall_custom/entrypoint" "$custom_rules" >/dev/null

echo "Applying rate limit on authentication..."
rate_rules=$(jq -n '{rules: [
  {
    description: "Rate limit sign-in, sign-up and password reset: 5 requests per 10 seconds per IP",
    expression: "starts_with(http.request.uri.path, \"/api/auth/sign-in\") or starts_with(http.request.uri.path, \"/api/auth/sign-up\") or starts_with(http.request.uri.path, \"/api/auth/request-password-reset\") or starts_with(http.request.uri.path, \"/api/auth/forget-password\")",
    action: "block",
    ratelimit: {
      characteristics: ["cf.colo.id", "ip.src"],
      period: 10,
      requests_per_period: 5,
      mitigation_timeout: 10
    }
  }
]}')
api PUT "/zones/$zone_id/rulesets/phases/http_ratelimit/entrypoint" "$rate_rules" >/dev/null

echo "Done. Review under Security > WAF in the Cloudflare dashboard."
echo "Also turn on, in the dashboard: Security > Bots > Bot Fight Mode."
