# AI Resume Builder: production deployment (phase 1)

AI Resume Builder runs [Reactive Resume](https://github.com/AmruthPillai/Reactive-Resume) (MIT licence) on a home
server, with a local AI model, behind a Cloudflare Tunnel, and operated like a real production service.

This folder holds everything for phase 1: the production Docker Compose stack, host hardening, and Cloudflare edge
security. Monitoring, backups, staging, CI/CD and SLOs come in later phases.

## Architecture

```
 Visitor ──HTTPS──▶ Cloudflare edge (WAF, rate limit, TLS)
                          │  outbound-only tunnel, no open ports on the router or server
                          ▼
 ┌──────────────────── home server (Docker) ─────────────────────┐
 │ cloudflared ──edge──▶ app (port 3000, 127.0.0.1 only)          │
 │                        ├──data (internal)──▶ postgres, redis   │
 │                        └──ai   (internal)──▶ ollama            │
 │                                               └─egress─▶ model downloads
 └────────────────────────────────────────────────────────────────┘
```

| Service       | Image                    | Purpose                                                     |
| ------------- | ------------------------ | ----------------------------------------------------------- |
| `app`         | built from this repo     | Web app, API, PDF export. Uploads in the `app_data` volume. |
| `postgres`    | `postgres:18`            | Main database (`postgres_data` volume).                     |
| `redis`       | `redis:8-alpine`         | Rate limits, sessions and AI streams. Password protected.   |
| `ollama`      | `ollama/ollama`          | Local LLMs, models kept in the `ollama_data` volume.        |
| `ollama_pull` | `ollama/ollama`          | One-shot job that downloads the models.                     |
| `cloudflared` | `cloudflare/cloudflared` | Cloudflare Tunnel connector. Read-only, no capabilities.    |

Security choices worth knowing:

- **No inbound ports.** Nothing listens on the LAN except SSH. The site is reachable only through the tunnel.
- **Network segmentation.** Postgres, Redis and Ollama sit on internal networks with no internet access. Only the
  app can reach them.
- **Real visitor IPs.** `TRUSTED_PROXIES` trusts only cloudflared's fixed address, so rate limits and the later
  login-attempt tracking see the visitor, not the tunnel.
- **AI is server-managed.** `AI_PROVIDER=ollama` gives everyone the local model and stops users from adding their own
  AI endpoints. That is what makes `FLAG_ALLOW_UNSAFE_AI_BASE_URL` (needed for `http://ollama`) safe on a public
  site. Do not remove `AI_PROVIDER` while that flag is on.
- **Secrets stay out of git.** Everything secret lives in `deploy/.env` (git-ignored, mode 600).
- Containers run with `no-new-privileges`, memory limits and log rotation.

## Your steps

These need your hands, in this order. Commands run on the server unless stated.

### 1. Prepare the server (once)

1. Install **Ubuntu Server 24.04 LTS** (Debian 12 also works).
2. From your laptop, copy your SSH key and check that key login works:
   ```bash
   ssh-copy-id <you>@<server-ip>
   ssh <you>@<server-ip>
   ```
3. Install Docker Engine and the Compose plugin with the official script, then let your user run Docker:
   ```bash
   curl -fsSL https://get.docker.com | sudo sh
   sudo usermod -aG docker $USER   # log out and back in afterwards
   ```
4. Clone your fork:
   ```bash
   git clone https://github.com/hedobriggs/ai-resume-builder.git ~/ai-resume-builder
   cd ~/ai-resume-builder
   ```

### 2. Harden the host

Keep a second SSH session open while you do this, in case something locks you out. Use your home network's range
(usually `192.168.1.0/24` or `192.168.0.0/24`; `ip -4 addr` shows yours).

```bash
sudo LAN_CIDR=192.168.1.0/24 ADMIN_USER=$USER deploy/host/harden.sh
```

It turns on automatic security updates (reboot at 04:00 when needed), makes SSH key-only with no root login,
sets the firewall to deny everything inbound except SSH from your LAN, adds fail2ban, sets Docker log rotation and
safe defaults, and applies kernel network hardening. Then open a new SSH session to confirm you can still get in.

Check it any time with:

```bash
sudo deploy/host/check.sh
```

### 3. Create the Cloudflare Tunnel

1. In the Cloudflare dashboard, open **Zero Trust → Networks → Tunnels → Create a tunnel**, choose **Cloudflared**,
   name it `ai-resume-builder`.
2. On the install screen, copy the token (the long string after `--token`). You don't need to run their install
   command; our `cloudflared` container uses the token.
3. Add a **Public hostname**: subdomain `resume` (or your choice), your domain, service type **HTTP**, URL
   `app:3000`.

Cloudflare creates the DNS record for you. Because your DNS is already on Cloudflare, nothing changes at GoDaddy.

### 4. Create the Gmail App Password

1. Turn on 2-Step Verification on the Gmail account if it isn't already.
2. Create an App Password at <https://myaccount.google.com/apppasswords>, named `ai-resume-builder`.

This is used for sign-up verification and password-reset emails. Alerting email comes in the monitoring phase.

### 5. Configure secrets

```bash
deploy/scripts/gen-secrets.sh
nano deploy/.env
```

Fill in `APP_URL` (for example `https://resume.yourdomain.co.uk`), `CLOUDFLARE_TUNNEL_TOKEN`, `SMTP_USER` (your
Gmail address), `SMTP_PASS` (the App Password) and `SMTP_FROM`. Save a copy of the whole file in your password
manager: without `AUTH_SECRET` and `ENCRYPTION_SECRET` a restored backup is unusable.

### 6. Deploy

```bash
deploy/scripts/deploy.sh
```

It builds the app from the checked-out commit, starts everything, downloads the AI models (about 7 GB the first time),
and waits until the app reports healthy. Then open your `APP_URL`, create your account, and try an AI feature. The
first AI request after a restart is slow while the model loads into memory.

### 7. Apply Cloudflare edge security

Create an API token at **My Profile → API Tokens → Create Custom Token**, limited to your zone, with
`Zone · Zone WAF · Edit`, `Zone · Zone Settings · Edit` and `Zone · Zone · Read`. Then:

```bash
sudo apt install -y jq
CF_API_TOKEN=<token> CF_ZONE_NAME=<yourdomain.co.uk> deploy/cloudflare/apply-security.sh
```

That sets HTTPS-only and TLS 1.2 or newer, blocks internal endpoints and scanner paths, challenges scripted sign-in
attempts, and rate-limits sign-in, sign-up and password reset to 5 requests per 10 seconds per IP. Finally, turn on
**Security → Bots → Bot Fight Mode** in the dashboard. You can delete the API token afterwards.

### 8. Pin image versions

After the first deploy works, pin the versions you tested so an upstream release can't change prod unexpectedly:

```bash
docker compose -f deploy/compose.prod.yml --env-file deploy/.env exec ollama ollama --version
docker compose -f deploy/compose.prod.yml --env-file deploy/.env run --rm --no-deps cloudflared --version
```

Put those numbers in `OLLAMA_VERSION` and `CLOUDFLARED_VERSION` in `deploy/.env`.

## Day-to-day

```bash
alias prod='docker compose -f ~/ai-resume-builder/deploy/compose.prod.yml --env-file ~/ai-resume-builder/deploy/.env'
prod ps                      # status and health of every service
prod logs -f --tail 100 app  # follow app logs
curl -s localhost:3000/api/health   # app, database, storage and Redis health
git pull && deploy/scripts/deploy.sh   # deploy a new version
```

Data lives in Docker volumes (`postgres_data`, `app_data`, `redis_data`, `ollama_data`). Backups to Backblaze B2
arrive in a later phase; until then, don't run `docker compose down -v`, which deletes them.

## Coming next

Monitoring (Prometheus, Grafana, Loki), email and ntfy alerts, an external uptime check, synthetic traffic bots,
off-site backups with restore tests, staging, CI/CD with security scans, SLOs set from a measured baseline, runbooks,
and the approval-gated self-healing agent.
