# Alert runbook

One entry per alert, linked from every alert email and ntfy message. Each entry says what the alert means, how to
confirm it, and the first things to try. Write down what you found and did in your ops log; when an entry turns out
wrong or incomplete, fix it here in the same pull request as the fix.

All commands run on the VM. Set up the alias once:

```bash
alias prod='docker compose -f ~/ai-resume-builder/deploy/compose.prod.yml -f ~/ai-resume-builder/deploy/compose.monitoring.yml --env-file ~/ai-resume-builder/deploy/.env'
```

Severities: **critical** pages your phone at high priority and needs action now; **warning** can wait until you're at
a keyboard, but not until next week.

---

## Availability

### PublicSiteDown

The uptime probe can't load `APP_URL` through Cloudflare for 5 minutes. Visitors probably see an error page.

1. Is the app itself healthy? Check the *Morning check* tiles: if **App health** is also red, go to
   [AppUnhealthy](#appunhealthy). If **Tunnel connections** is 0, go to [TunnelDisconnected](#tunneldisconnected).
2. `curl -sI "$(grep ^APP_URL ~/ai-resume-builder/deploy/.env | cut -d'"' -f2)"`: a Cloudflare 1033 or 530 page means
   the tunnel; a 502 means cloudflared can't reach the gateway (see [GatewayDown](#gatewaydown)); a 403 means a
   Cloudflare WAF rule is blocking (check **Security → Events**).
3. Check [Cloudflare's status page](https://www.cloudflarestatus.com/) for an incident.
4. If the VM itself is unreachable over SSH, use the Oracle console (**Instance → Console connection**) and check
   whether the instance is running.

### AppUnhealthy

`/api/health` reports the database, storage or Redis as unhealthy.

```bash
curl -s localhost:3000/api/health | jq     # which dependency is unhealthy
prod ps                                     # is postgres or redis down or restarting?
prod logs --tail 100 app
```

- Database: `prod logs --tail 50 postgres`. Disk full? See [HostDiskSpaceLow](#hostdiskspacelow).
- Redis: `prod logs --tail 50 redis`. A wrong `REDIS_PASSWORD` after editing `.env` is a classic.
- Storage: the `app_data` volume; disk full again is the usual cause.
- If a dependency restarted on its own, `prod up -d` brings everything back to the declared state.

### GatewayDown

nginx in front of the app isn't answering. With the tunnel pointed at `gateway:8080`, the site is down.

```bash
prod logs --tail 50 gateway
prod exec gateway nginx -t          # config error?
prod up -d gateway
```

Emergency bypass: in the Cloudflare tunnel's public hostname, point the app back at `app:3000`. The site works
without the gateway, but request and login metrics stop until you switch back.

### TunnelDisconnected

cloudflared has no connection to Cloudflare for 5 minutes. The site is offline.

```bash
prod logs --tail 50 cloudflared
prod restart cloudflared
```

- `Unauthorized` or `token` errors: the tunnel was deleted or the token rotated. Copy the token again from the
  Cloudflare dashboard into `CLOUDFLARE_TUNNEL_TOKEN` and run `deploy/scripts/deploy.sh --no-build`.
- DNS or connection timeouts: the VM has lost outbound internet. Check `curl -sI https://cloudflare.com`.

### TunnelDegraded

cloudflared normally keeps 4 connections to two Cloudflare data centres; it has had fewer than 2 for 30 minutes. The
site works but has less redundancy. Usually a Cloudflare-side blip that clears by itself; `prod restart cloudflared`
if it persists.

### PublicCertificateExpiringSoon

Cloudflare's edge certificate for the site expires in under 14 days. Cloudflare renews Universal SSL automatically,
so this means renewal is stuck. Check **SSL/TLS → Edge Certificates** in the dashboard; the DNS records must still be
proxied (orange cloud).

## App

### AppHighErrorRate

More than 5% of requests returned 5xx for 10 minutes.

1. *App, traffic & logins* → **Server errors (gateway 5xx)** shows which paths fail.
2. **App errors** log panel, or `prod logs --tail 200 app`, shows why.
3. Just deployed? Roll back: `git checkout <previous-commit> && deploy/scripts/deploy.sh`.
4. 502/504 from the gateway with no app errors: the app is overloaded or restarting (`prod ps`).

### AppErrorLogSpike

The app logged more than 20 error-looking lines in 15 minutes. Open *App, traffic & logins* → **App errors**. One
repeating message is usually one bug: note it, find the code path, and open an issue. Database or Redis errors point
to [AppUnhealthy](#appunhealthy).

### AppSlowResponses

p95 latency, excluding AI and PDF/DOCX export, is above 3 seconds for 15 minutes. That threshold is a placeholder
until there's a baseline.

- *Host & containers*: is CPU pinned? AI generation on 3 of 4 cores can starve the app; see
  [HostHighCpu](#hosthighcpu).
- *App, traffic & logins* → **Latency p95 by route** shows which route group is slow.
- Postgres connections near the limit? See [PostgresTooManyConnections](#postgrestoomanyconnections).

## Security

### FailedLoginBurst

More than 20 failed sign-ins in 15 minutes: someone is probably guessing passwords.

1. *App, traffic & logins* → **Failed sign-ins by source IP** shows who.
2. One or a few IPs: block them in Cloudflare (**Security → WAF → Tools → IP Access Rules**, action Block).
3. Many IPs (distributed): tighten the sign-in rate limit in `deploy/cloudflare/apply-security.sh`, or turn on
   **Under Attack mode** temporarily.
4. Check nobody got in: *New sessions* in the same window, and in the app's admin area look for unfamiliar sessions.

### LoginRateLimitHit

Cloudflare's or the app's rate limits rejected more than 10 auth requests in 15 minutes. The limits are doing their
job; check the source IPs as for [FailedLoginBurst](#failedloginburst) and block repeat offenders.

### SignupSpike

More than 20 sign-ups in an hour. For a portfolio project that's almost certainly bots. Check the new accounts; if
they're junk, set `FLAG_DISABLE_SIGNUPS="true"` in `deploy/.env` and run `deploy/scripts/deploy.sh --no-build`, then
consider a Cloudflare Turnstile or WAF challenge on `/api/auth/sign-up`.

## AI

### OllamaDown

Ollama's API doesn't answer. Every AI feature fails.

```bash
prod ps ollama
prod logs --tail 100 ollama
prod restart ollama
```

OOM-killed? `docker inspect -f '{{.State.OOMKilled}}' resume_prod-ollama-1`. If true, the model is too big for
`OLLAMA_MEMORY`: use a smaller model or raise the cap (the VM has 24 GB; check the budget in `deploy/README.md`).

### AiGenerationFailing

Ollama is up, but the 5-minute synthetic test (one token from `AI_MODEL`) failed twice in a row.

```bash
prod exec ollama ollama list                     # is AI_MODEL downloaded?
prod exec ollama ollama run llama3.2:3b "Say OK" # try it by hand (use your AI_MODEL)
```

- Model missing (new volume, or `AI_MODEL` changed): `prod up ollama_pull`.
- Timing out: see [AiGenerationSlow](#aigenerationslow).
- Out of memory: see [OllamaDown](#ollamadown).

### AiGenerationSlow

A one-token generation has taken over 60 seconds for 30 minutes. Normal is a few seconds with the model loaded, and
up to a minute when it has to load from disk.

- *AI & Ollama* → **Ollama CPU**: pinned at the 3-core limit means real users are generating; it should pass.
- **Model in memory** flipping between loaded and unloaded: the model is being evicted, so every request reloads it.
  Check nothing else is loading a second model (`OLLAMA_MAX_LOADED_MODELS=1`).
- VM-wide CPU pressure: see [HostHighCpu](#hosthighcpu).

### OllamaErrors

Ollama returned more than 3 server errors in 15 minutes. *AI & Ollama* → **Ollama logs** shows the requests and
errors. Out-of-memory and context-length errors are the usual causes.

## Host

### HostHighCpu

The VM's CPU has been above 90% for 20 minutes. *Host & containers* → **CPU by container** shows who. Ollama during
heavy AI use is expected for short periods; sustained, it starves the app. Anything else (a runaway container, or a
crypto miner, which would be a security incident) needs investigating: `top`, `prod top`.

### HostLowMemory

Less than 10% of the VM's memory is available. The kernel will start killing processes soon.

```bash
free -h
docker stats --no-stream --format 'table {{.Name}}\t{{.MemUsage}}'
```

Every container has a memory cap, so the culprit is usually something outside Docker, or the caps adding up to more
than the VM has (check the budget in `deploy/README.md`).

### HostOomKill

The kernel killed a process for running out of memory. `sudo dmesg -T | grep -i -A5 'killed process'` names it. If
it was inside a container, [ContainerOomKilled](#containeroomkilled) fires too.

### HostDiskSpaceLow

The root disk is below 15% free (warning), below 5% (critical), or on course to fill within 24 hours. Covers
*HostDiskSpaceCritical* and *HostDiskWillFillIn24h* too.

```bash
df -h /
docker system df                  # images, containers, volumes, build cache
sudo du -xh /var/lib/docker --max-depth=2 | sort -h | tail
```

Safe to remove: `docker builder prune -f` (build cache, often several GB after app builds) and
`docker image prune -f` (old app images). **Never** `docker volume prune` or `prod down -v`: those delete the
database. Prometheus keeps at most `PROMETHEUS_RETENTION_SIZE` (8 GB) and Loki 14 days, so lower those if
monitoring itself is the cause.

### HostRebooted

The VM booted less than 15 minutes ago. At around 04:00 that's unattended-upgrades installing a kernel update, which
is fine: check everything came back on the *Morning check*. At any other time, find out why:
`last -x | head`, `journalctl -b -1 -p err | tail -50`, and the Oracle console's instance history (Oracle sometimes
does maintenance reboots and emails about them first).

## Containers

### ContainerRestarting

A container restarted more than twice in 30 minutes: it's crash-looping.

```bash
prod ps
prod logs --tail 100 <service>
```

Usually a bad config value after editing `deploy/.env`, or a dependency it can't reach.

### ContainerOomKilled

A container hit its memory limit and was killed. `prod logs --tail 50 <service>` shows what it was doing. If the
usage is legitimate, raise that service's `memory:` limit in the compose file, keeping the VM total within budget.

### ContainerNearMemoryLimit

A container has used over 90% of its memory limit for 15 minutes. It isn't failing yet. For Ollama, a larger model
than the limit was sized for is the usual reason. For Prometheus or Loki, more data than expected: check cardinality
or shorten retention.

### PostgresDown

postgres-exporter can't reach the database. If [AppUnhealthy](#appunhealthy) fires too, the database is really down:
`prod logs --tail 100 postgres`. If only this alert fires, the `monitoring` role is the problem:
`prod up monitoring_db_init` re-creates it, and its logs show any error.

### PostgresTooManyConnections

Connections are above 80% of `max_connections`. `prod exec postgres psql -U resume -c "select state, count(*) from
pg_stat_activity group by 1"`. Many `idle in transaction` connections point to an app bug.

## Monitoring

### ScrapeTargetDown

Prometheus can't scrape one of its targets for 5 minutes, so the panels and alerts that rely on it are blind.
`prod ps` to see whether that container is running, then its logs. `up` is listed per target in *Host & containers*
→ **Scrape targets**.

### AlertDeliveryFailing

Alertmanager couldn't deliver notifications. This alert usually still reaches you through the other channel.

- `integration="email"`: the Gmail App Password was revoked or `SMTP_USER`/`SMTP_PASS` changed. Create a new App
  Password, update `deploy/.env`, and `prod up -d alertmanager`.
- `integration="webhook"`: ntfy can't be reached or rejected the message. Check `NTFY_URL` (and `NTFY_TOKEN` if you
  use one) and try the `curl` test in `deploy/monitoring/README.md`.

`prod logs --tail 50 alertmanager` shows the exact error.

### LogPipelineStalled

Loki has received no log lines for 15 minutes, so the request, login and error metrics have stopped too.

```bash
prod logs --tail 50 alloy
prod logs --tail 50 docker_proxy
prod logs --tail 50 loki
prod restart alloy
```

### PrometheusRuleErrors

An alert rule fails to evaluate, so it can never fire. Prometheus's logs show which rule and why:
`prod logs prometheus | grep -i 'rule'`. Usually a typo in a recently edited `rules/alerts.yml`; validate with
`prod exec prometheus promtool check rules /etc/prometheus/rules/alerts.yml`.

### Watchdog

Not a problem: it fires all the time on purpose so the dead man's switch keeps getting pinged. Never silence it. If
healthchecks.io emails you that pings stopped, Prometheus, Alertmanager or the whole VM is down: try SSH, then the
Oracle console.
