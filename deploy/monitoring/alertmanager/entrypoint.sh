#!/bin/sh
# Writes Alertmanager's config from deploy/.env values, then starts Alertmanager.
# Alertmanager can't read environment variables itself, and the secrets must stay out of git.
#
# Routing
#   critical -> email + ntfy (high priority, phone buzzes)
#   warning  -> email + ntfy (default priority)
#   Watchdog -> dead man's switch URL every minute (if DEADMANS_SWITCH_URL is set), nowhere else
set -eu

cfg=/alertmanager/alertmanager.yml
umask 077

ntfy_auth=""
if [ -n "${NTFY_TOKEN:-}" ]; then
  ntfy_auth="
        http_config:
          authorization:
            credentials: '${NTFY_TOKEN}'"
fi

# The ntfy server formats Alertmanager's JSON itself (?template=alertmanager); priority and tags go in the URL.
ntfy_url="${NTFY_URL%%\?*}"

deadman_receiver="    webhook_configs: []"
if [ -n "${DEADMANS_SWITCH_URL:-}" ]; then
  deadman_receiver="    webhook_configs:
      - url: '${DEADMANS_SWITCH_URL}'
        send_resolved: false"
fi

cat > "$cfg" <<CONF
global:
  smtp_smarthost: 'smtp.gmail.com:587'
  smtp_from: 'AI Resume Builder alerts <${SMTP_USER}>'
  smtp_auth_username: '${SMTP_USER}'
  smtp_auth_password: '${SMTP_PASS}'
  smtp_require_tls: true
  resolve_timeout: 5m

templates: []

route:
  receiver: email-and-ntfy
  group_by: [alertname, service, probe]
  group_wait: 30s
  group_interval: 5m
  repeat_interval: 4h
  routes:
    - matchers: ['alertname = "Watchdog"']
      receiver: deadmans-switch
      group_wait: 0s
      group_interval: 1m
      repeat_interval: 1m
    - matchers: ['severity = "critical"']
      receiver: email-and-ntfy-urgent
      repeat_interval: 1h

# While the whole site is down, don't also page for every symptom of it.
inhibit_rules:
  - source_matchers: ['alertname = "PublicSiteDown"']
    target_matchers: ['alertname =~ "AppSlowResponses|AppHighErrorRate|TunnelDegraded"']
  - source_matchers: ['alertname = "OllamaDown"']
    target_matchers: ['alertname =~ "AiGenerationFailing|AiGenerationSlow|OllamaErrors"']
  - source_matchers: ['alertname = "HostDiskSpaceCritical"']
    target_matchers: ['alertname =~ "HostDiskSpaceLow|HostDiskWillFillIn24h"']

receivers:
  - name: email-and-ntfy
    email_configs:
      - to: '${ALERT_EMAIL_TO}'
        send_resolved: true
    webhook_configs:
      - url: '${ntfy_url}?template=alertmanager&priority=default&tags=warning'
        send_resolved: true${ntfy_auth}

  - name: email-and-ntfy-urgent
    email_configs:
      - to: '${ALERT_EMAIL_TO}'
        send_resolved: true
    webhook_configs:
      - url: '${ntfy_url}?template=alertmanager&priority=high&tags=rotating_light'
        send_resolved: true${ntfy_auth}

  - name: deadmans-switch
${deadman_receiver}
CONF

exec /bin/alertmanager --config.file="$cfg" --storage.path=/alertmanager
