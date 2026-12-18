# Monitoring: Prometheus, Grafana, Loki, Alertmanager

Everything the engineer on call (you) needs to answer three questions every morning: **is it up, what happened
overnight, and is anything trending the wrong way?** It runs on the same Oracle Always Free VM as the app, uses arm64
images, and costs nothing.

```
 Visitor ─▶ Cloudflare ─▶ cloudflared ─▶ gateway (nginx, JSON access log) ─▶ app ─▶ postgres, redis, ollama
                              │                  │ logs                          │ logs        │
                              │ /metrics         ▼                               ▼             ▼
                              │            Alloy ──────── logs ───────────▶ Loki (14 days)
                              │              │ metrics from logs (requests, logins, errors, Ollama calls)
                              ▼              ▼
 node-exporter (VM) ──▶  Prometheus (30 days) ◀── cAdvisor (containers), postgres-exporter, blackbox probes
                              │ alert rules                                   (app, public URL, Ollama, 1-token AI test)
                              ▼
                        Alertmanager ──▶ Gmail (email)  ──▶ ntfy (phone push)  ──▶ healthchecks.io (dead man's switch)

 You ──▶ Cloudflare Access (email code) ──▶ grafana.<your-domain> ──▶ Grafana login ──▶ dashboards
```

| Component           | What it does                                                                        | Memory cap |
| ------------------- | ----------------------------------------------------------------------------------- | ---------- |
| `prometheus`        | Stores metrics for 30 days (max 8 GB), evaluates the alert rules                    | 1 GB       |
| `alertmanager`      | Groups alerts and sends email + ntfy; pings the dead man's switch                   | 128 MB     |
| `grafana`           | Dashboards. The only monitoring service reachable from outside (through the tunnel) | 512 MB     |
| `loki`              | Stores container logs for 14 days                                                   | 768 MB     |
| `alloy`             | Ships container logs to Loki and turns log lines into metrics                       | 384 MB     |
| `docker_proxy`      | Read-only Docker API for Alloy (list containers, read logs; no start/stop/exec)     | 64 MB      |
| `node_exporter`     | VM CPU, memory, disk, network                                                       | 64 MB      |
| `cadvisor`          | Per-container CPU, memory, restarts, OOM kills                                      | 256 MB     |
| `blackbox`          | Probes: app health, public URL, Grafana, Ollama API, model loaded, AI generation    | 64 MB      |
| `postgres_exporter` | Database up, connections, size                                                      | 64 MB      |
| `gateway` (prod)    | nginx in front of the app; one JSON log line per request                            | 128 MB     |

About 3.4 GB of limits in total; in practice it uses well under half of that.

## What is measured

| Area           | Signals                                                                                                                                                                                                   |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Host           | CPU by mode, load, memory available, disk free and fill-rate prediction, disk I/O, network, reboots, OOM kills                                                                                            |
| Containers     | CPU, memory against each container's limit, restarts, OOM kills                                                                                                                                           |
| Availability   | Public URL through Cloudflare (every minute, includes TLS expiry), app `/api/health` (database, storage, Redis), gateway, tunnel connections                                                              |
| App            | Requests by route group and status, 5xx ratio, p50/p95 latency, app error log lines                                                                                                                       |
| Logins         | Successful, failed (401/403) and rate-limited (429) sign-ins; sign-ups; new sessions and active users from the database; failed sign-ins by source IP and country                                         |
| AI             | Ollama API up, model loaded, a real one-token generation every 5 minutes (success and latency), Ollama 5xx, requests over a minute, Ollama CPU/memory, AI requests by feature and model from the database |
| The monitoring | Scrape targets down, alert delivery failures, log pipeline stalled, rule errors, and the Watchdog heartbeat                                                                                               |

**Why a gateway?** The app has no metrics endpoint and doesn't log requests. Rather than change the app (another
thread is working on it), a tiny nginx in front of it logs every request as JSON: route group, status, duration, and
the visitor's IP and country from Cloudflare. Query strings are never logged and password-reset tokens in paths are
masked, so no secrets reach the logs. The app trusts the gateway as a proxy, so rate limits still see real visitor IPs.

**Where login data comes from.** Failed sign-ins only exist as HTTP 401/403 responses, so they come from the gateway
log. Successful sign-ins are counted both from the gateway and from the database's `session` table (which also covers
OAuth and passkey sign-ins). Grafana reads the database with a `monitoring` role that can only see a few non-sensitive
columns: no resume content, emails, password hashes or session tokens
([init-monitoring.sh](postgres/init-monitoring.sh)).

## Dashboards

All in Grafana's **AI Resume Builder** folder. _Morning check_ is the home page.

| Dashboard             | Use it for                                                                                        |
| --------------------- | ------------------------------------------------------------------------------------------------- |
| **Morning check**     | The daily 5-minute routine below. Traffic lights, firing alerts, 24h summary, trends.             |
| Host & containers     | Drilling into the VM, each container, Postgres, the tunnel and the monitoring stack itself.       |
| App, traffic & logins | Request rates, errors, latency by route, sign-in outcomes, failed sign-ins by IP, app error logs. |
| AI & Ollama           | Model health, generation latency, Ollama resources, AI usage by feature and model, Ollama logs.   |

Dashboards are generated by [build_dashboards.py](grafana/build_dashboards.py) and provisioned read-only. To change
one, edit the script, run `python3 deploy/monitoring/grafana/build_dashboards.py && pnpm format`, commit, and deploy. For quick
experiments, use **Save as** in Grafana to make an editable copy.

## The morning check

Open `https://grafana.<your-domain>` (it lands on _Morning check_) and work top to bottom. Keep a short ops log
(a notes file is fine): date, anything red, what you did. That log is your interview material.

1. **Row 1, "Is it up right now?"** Every tile green? Anything red means start with that alert's
   [runbook entry](RUNBOOK.md) before reading anything else.
2. **Firing alerts table.** Empty is the goal. For each alert: fix it, or silence it in Alertmanager with a comment
   saying why and for how long. Never silence _Watchdog_.
3. **Row 2, "What happened in the last 24 hours?"** 5xx errors, failed sign-ins, app error lines, container restarts.
   Restarts right after your own deploy are expected; others aren't. Drill into _App, traffic & logins_ or
   _AI & Ollama_ for anything non-zero you can't explain.
4. **Row 3, "Is anything trending the wrong way?"** Disk free, memory available, AI latency, p95 latency. Write the
   numbers in your ops log each day.
5. **Alert channels.** If anything fired overnight, check it reached both your inbox and the ntfy app. Once a week,
   check healthchecks.io shows the dead man's switch as up.

## SLOs: not yet

No SLO targets are set on purpose: there is no baseline yet. The thresholds in the alert rules are generic starting
points. After 1-2 weeks of real data (plus the synthetic traffic planned for a later phase), use the morning-check
numbers to pick targets, for example availability of the public probe, p95 latency excluding AI and exports, and AI
generation success rate. Then add SLO recording rules and burn-rate alerts, and retire the generic thresholds they
replace.

## Setup

These steps assume phase 1 is already deployed. Commands run on the VM, from `~/ai-resume-builder`.

### 1. Update the code and settings

```bash
git pull
deploy/scripts/gen-secrets.sh   # adds the new monitoring settings to deploy/.env; never changes existing values
nano deploy/.env
```

Fill in `GRAFANA_URL` (for example `https://grafana.yourdomain.co.uk`) and `ALERT_EMAIL_TO`. `NTFY_URL`,
`GRAFANA_ADMIN_PASSWORD` and `MONITORING_DB_PASSWORD` were generated. Save the updated file in your password manager.

### 2. Allow Prometheus to reach the host metrics

Re-run the hardening script (it is idempotent) so the firewall gets the one internal rule node-exporter needs:

```bash
sudo SSH_ALLOWED_CIDR=<your-home-ip>/32 ADMIN_USER=$USER deploy/host/harden.sh
```

### 3. Phone alerts (ntfy)

Install the **ntfy** app (Android or iOS), tap **+**, and subscribe to the topic at the end of `NTFY_URL` (the part
after `https://ntfy.sh/`). Test it from the VM:

```bash
curl -d "Test alert from the Oracle VM" "$(grep ^NTFY_URL deploy/.env | cut -d'"' -f2)"
```

### 4. Dead man's switch (recommended)

Alerts can't tell you the VM is dead, because the VM sends them. healthchecks.io's free plan fixes that: create a
check with period **1 minute** and grace **5 minutes**, add your email as the integration, and put its ping URL
(`https://hc-ping.com/...`) in `DEADMANS_SWITCH_URL`. Alertmanager pings it every minute through the always-firing
_Watchdog_ alert; if the pings stop, healthchecks.io emails you.

### 5. Deploy

```bash
deploy/scripts/deploy.sh
```

### 6. Route the tunnel through the gateway and add Grafana

In **Cloudflare Zero Trust → Networks → Tunnels → ai-resume-builder → Public hostnames**:

1. Edit the app's hostname (`resume`): change the service URL from `app:3000` to **`gateway:8080`**. The site keeps
   working either way, but request, error and login metrics only exist for traffic that goes through the gateway.
2. Add a public hostname: subdomain **`grafana`**, your domain, service type **HTTP**, URL **`grafana:3000`**.

### 7. Put Grafana behind Cloudflare Access

Grafana has its own login, but it shouldn't be the only lock on the door. Cloudflare Access (free for up to 50 users)
adds a second one at the edge, so nobody can even reach Grafana's login page without an email code:

1. **Zero Trust → Access → Applications → Add an application → Self-hosted**.
2. Application domain: `grafana.<your-domain>`. Session duration: 24 hours.
3. Policy: action **Allow**, include **Emails** = your own email address.
4. Login method: **One-time PIN** (on by default).

Then open `GRAFANA_URL`: Cloudflare asks for a code sent to your email, then Grafana asks for `admin` and
`GRAFANA_ADMIN_PASSWORD`. Change nothing else; anonymous access and sign-up are off.

### 8. Prove the alerts work

Fire a test alert through the real pipeline (email and ntfy should both arrive within a minute):

```bash
alias prod='docker compose -f ~/ai-resume-builder/deploy/compose.prod.yml -f ~/ai-resume-builder/deploy/compose.monitoring.yml --env-file ~/ai-resume-builder/deploy/.env'
prod exec alertmanager amtool alert add alertname=TestAlert severity=warning \
  --annotation='summary="Test alert, please ignore"' --alertmanager.url=http://localhost:9093
```

### 9. External uptime check (recommended)

Everything above runs on the VM. For a view from outside, add a free monitor at UptimeRobot (or Better Stack) for
`APP_URL`, with email alerts. It catches problems even Cloudflare's side of the tunnel can have.

## Reaching Prometheus, Alertmanager and Loki

They have no public route and no host port. Use Grafana's **Explore** for queries and **Alerting → Silences**
(Alertmanager datasource) for silences. For their own UIs, forward a port over SSH to the container's address on the
monitoring network:

```bash
# On the VM: find the addresses
docker inspect -f '{{.Name}} {{(index .NetworkSettings.Networks "resume_prod_monitoring").IPAddress}}' \
  resume_prod-prometheus-1 resume_prod-alertmanager-1
# On your laptop (then open http://localhost:9090 and http://localhost:9093)
ssh -L 9090:<prometheus-ip>:9090 -L 9093:<alertmanager-ip>:9093 ubuntu@<vm-ip>
```

## Files

| Path                          | What                                                                   |
| ----------------------------- | ---------------------------------------------------------------------- |
| `../compose.monitoring.yml`   | The monitoring services                                                |
| `gateway/nginx.conf`          | The gateway: proxy settings, route groups, JSON log format             |
| `prometheus/prometheus.yml`   | Scrape targets and probes                                              |
| `prometheus/rules/alerts.yml` | Alert rules (each links to [RUNBOOK.md](RUNBOOK.md))                   |
| `alertmanager/entrypoint.sh`  | Writes Alertmanager's config (routing, email, ntfy) from `deploy/.env` |
| `alloy/config.alloy`          | Log collection and log-derived metrics                                 |
| `loki/loki.yml`               | Log storage and retention                                              |
| `blackbox/blackbox.yml`       | Probe definitions, including the AI generation test                    |
| `postgres/init-monitoring.sh` | The read-only `monitoring` database role                               |
| `grafana/provisioning/`       | Datasources and dashboard loading                                      |
| `grafana/build_dashboards.py` | Generates `grafana/dashboards/*.json`                                  |
