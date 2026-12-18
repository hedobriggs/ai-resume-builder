# AI Resume Builder: production deployment (phase 1)

AI Resume Builder runs [Reactive Resume](https://github.com/AmruthPillai/Reactive-Resume) (MIT licence) on an Oracle
Cloud **Always Free** VM, with a local AI model, behind a Cloudflare Tunnel, and operated like a real production
service. Target cost: £0.

This folder holds the production Docker Compose stack, host hardening, Cloudflare edge security, and the monitoring
stack (Prometheus, Grafana, Loki, Alertmanager; see [monitoring/README.md](monitoring/README.md)). Backups, staging,
CI/CD and SLOs come in later phases.

## Architecture

```
 Visitor ──HTTPS──▶ Cloudflare edge (WAF, rate limit, TLS)          You ──▶ Cloudflare Access ──┐
                          │  outbound-only tunnel, no open ports on the router or server           │
                          ▼                                                                       ▼
 ┌───────── Oracle Cloud VM, Ampere A1 arm64 (Docker) ─────────────────────────────────────────────────┐
 │ cloudflared ──edge──▶ gateway (nginx) ──▶ app (port 3000, 127.0.0.1 only)     cloudflared ──▶ grafana │
 │                                            ├──data (internal)──▶ postgres, redis                     │
 │                                            └──ai   (internal)──▶ ollama ──egress──▶ model downloads   │
 │ monitoring: prometheus, alertmanager, loki, alloy, exporters, probes ──▶ email, ntfy (alerts)         │
 └───────────────────────────────────────────────────────────────────────────────────────────────────────┘
```

| Service       | Image                    | Purpose                                                      |
| ------------- | ------------------------ | ------------------------------------------------------------ |
| `app`         | built from this repo     | Web app, API, PDF export. Uploads in the `app_data` volume.  |
| `postgres`    | `postgres:18`            | Main database (`postgres_data` volume).                      |
| `redis`       | `redis:8-alpine`         | Rate limits, sessions and AI streams. Password protected.    |
| `ollama`      | `ollama/ollama`          | Local LLM (`llama3.2:3b`), kept in the `ollama_data` volume. |
| `ollama_pull` | `ollama/ollama`          | One-shot job that downloads the models.                      |
| `cloudflared` | `cloudflare/cloudflared` | Cloudflare Tunnel connector. Read-only, no capabilities.     |
| `gateway`     | `nginx`                  | Proxies to the app and logs each request for monitoring.     |

The monitoring services (Prometheus, Alertmanager, Grafana, Loki, Alloy and exporters) live in
`compose.monitoring.yml` and are described in [monitoring/README.md](monitoring/README.md).

All images are multi-arch and the app is built on the VM, so everything runs natively on arm64.

### Resource budget (Always Free: 4 OCPU, 24 GB RAM, 200 GB disk)

| Stack                                                 | CPU limit | Memory limit | Status      |
| ----------------------------------------------------- | --------- | ------------ | ----------- |
| Ollama (one 3B model)                                 | 3         | 6 GB         | this phase  |
| App                                                   | shared    | 2 GB         | this phase  |
| Postgres + Redis                                      | shared    | 2.5 GB       | this phase  |
| cloudflared                                           | shared    | 0.25 GB      | this phase  |
| Monitoring (Prometheus, Grafana, Loki, ...) + gateway | shared    | 3.4 GB       | this phase  |
| Staging (app + Postgres, no own Ollama)               | shared    | ~3 GB        | later phase |
| OS, Docker, page cache                                |           | ~6.6 GB      | headroom    |

CPU limits overlap on purpose: Ollama can use 3 cores when generating, and everything else is mostly idle. Staging
shares prod's Ollama rather than running a second copy. An 8B model fits in memory but answers 2 to 3 times slower on
4 ARM cores, so the 3B model is the default. `AI_FAST_MODEL` and `AI_CAPABLE_MODEL` in `deploy/.env` route quick edits
and job tailoring to different models; see the comments there for trying an 8B model.

Security choices worth knowing:

- **No inbound ports.** Only SSH is open, and only from your own address, at two layers: the Oracle security list and
  the VM's firewall. The site is reachable only through the tunnel.
- **Cloud metadata blocked.** Containers can't reach Oracle's metadata service, so an app bug can't leak the VM's
  cloud credentials.
- **Network segmentation.** Postgres, Redis and Ollama sit on internal networks with no internet access. Only the
  app can reach them.
- **Real visitor IPs.** `TRUSTED_PROXIES` trusts only the fixed addresses of cloudflared and the gateway, so rate
  limits and login tracking see the visitor, not the tunnel.
- **AI is server-managed.** `AI_PROVIDER=ollama` gives everyone the local model and stops users from adding their own
  AI endpoints. That is what makes `FLAG_ALLOW_UNSAFE_AI_BASE_URL` (needed for `http://ollama`) safe on a public
  site. Do not remove `AI_PROVIDER` while that flag is on.
- **Secrets stay out of git.** Everything secret lives in `deploy/.env` (git-ignored, mode 600).
- Containers run with `no-new-privileges`, memory limits and log rotation.

## Your steps

These need your hands, in this order. Commands run on the server unless stated.

### 1. Create the Oracle Cloud VM (once)

1. Sign up at <https://www.oracle.com/cloud/free/>. Pick your **home region** carefully (for example UK South,
   London): Always Free resources only exist there and it can't be changed later. A card is needed for identity
   checks; an Always Free account is not charged.
2. **Compute → Instances → Create instance**:
   - Image: **Canonical Ubuntu 24.04** (the aarch64 build is picked automatically for Ampere).
   - Shape: **Ampere → VM.Standard.A1.Flex**, **4 OCPUs, 24 GB memory**.
   - Boot volume: **100 GB** (keeps 100 GB of the free 200 GB for backups or staging later).
   - Networking: create a new VCN with a public subnet and a public IPv4 address.
   - SSH keys: paste your laptop's public key (`~/.ssh/id_ed25519.pub`; create one with `ssh-keygen -t ed25519`).
     If you get "Out of capacity for shape", try another availability domain or retry later; A1 capacity frees up
     through the day.
3. **Lock down the security list.** Open the VCN → **Security Lists → Default Security List**. Edit the ingress rule
   for TCP port 22 so its source is your home IP with `/32` (find it with `curl -s https://ifconfig.me` on your
   laptop). Leave no other ingress rule except the ICMP ones Oracle adds. Do not add 80 or 443: the tunnel doesn't need
   them.
4. Connect: `ssh ubuntu@<vm-public-ip>`.
5. Install Docker Engine and the Compose plugin, then let your user run Docker:
   ```bash
   curl -fsSL https://get.docker.com | sudo sh
   sudo usermod -aG docker $USER   # log out and back in afterwards
   ```
6. Clone your fork:
   ```bash
   git clone https://github.com/hedobriggs/ai-resume-builder.git ~/ai-resume-builder
   cd ~/ai-resume-builder
   ```

**Keeping it free.** Oracle may reclaim Always Free VMs that sit idle (under 20% CPU, network and memory use over 7
days). The running AI model and the later monitoring and synthetic traffic keep usage above that. Upgrading the account
to Pay As You Go removes the idle rule and still costs nothing within Always Free limits, but then a mistake could be
billed, so only do it with a budget alert set to £1 under **Billing → Budgets**.

### 2. Harden the VM

Keep a second SSH session open while you do this, in case something locks you out.

```bash
sudo SSH_ALLOWED_CIDR=<your-home-ip>/32 ADMIN_USER=$USER deploy/host/harden.sh
```

It replaces Oracle's default iptables rules with ufw (deny everything inbound except SSH from your address), turns on
automatic security updates (reboot at 04:00 when needed), makes SSH key-only with no root login, adds fail2ban, sets
Docker log rotation and safe defaults, blocks containers from the cloud metadata service, and applies kernel network
hardening. Then open a new SSH session to confirm you can still get in.

If your home IP changes and you're locked out, use **Instance → Console connection → Launch Cloud Shell connection** in
the Oracle console, update the security list, and run `sudo ufw allow from <new-ip>/32 to any port 22 proto tcp`.

Check the hardening any time with:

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

This is used for sign-up verification and password-reset emails, and for alert emails from the monitoring stack.

### 5. Configure secrets

```bash
deploy/scripts/gen-secrets.sh
nano deploy/.env
```

Fill in `APP_URL` (for example `https://resume.yourdomain.co.uk`), `CLOUDFLARE_TUNNEL_TOKEN`, `SMTP_USER` (your
Gmail address), `SMTP_PASS` (the App Password), `SMTP_FROM`, `GRAFANA_URL` (for example
`https://grafana.yourdomain.co.uk`) and `ALERT_EMAIL_TO`. Save a copy of the whole file in your password
manager: without `AUTH_SECRET` and `ENCRYPTION_SECRET` a restored backup is unusable.

### 6. Deploy

```bash
deploy/scripts/deploy.sh
```

It builds the app on the VM from the checked-out commit (10 to 15 minutes the first time on 4 ARM cores), starts
everything, downloads the AI model (about 2 GB the first time),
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

### 8. Set up monitoring

Follow [monitoring/README.md → Setup](monitoring/README.md#setup): phone alerts, the dead man's switch, pointing the
tunnel at the gateway, Grafana's hostname behind Cloudflare Access, and a test alert. If you deployed phase 1 before
monitoring existed, start from its step 1 (`git pull` and `gen-secrets.sh` add the new settings without touching
existing ones).

### 9. Pin image versions

After the first deploy works, pin the versions you tested so an upstream release can't change prod unexpectedly:

```bash
docker compose -f deploy/compose.prod.yml -f deploy/compose.monitoring.yml --env-file deploy/.env exec ollama ollama --version
docker compose -f deploy/compose.prod.yml -f deploy/compose.monitoring.yml --env-file deploy/.env run --rm --no-deps cloudflared --version
```

Put those numbers in `OLLAMA_VERSION` and `CLOUDFLARED_VERSION` in `deploy/.env`. The monitoring images are already
pinned in `compose.monitoring.yml`.

## Day-to-day

```bash
# Always pass both compose files: they are one Compose project.
alias prod='docker compose -f ~/ai-resume-builder/deploy/compose.prod.yml -f ~/ai-resume-builder/deploy/compose.monitoring.yml --env-file ~/ai-resume-builder/deploy/.env'
prod ps                      # status and health of every service
prod logs -f --tail 100 app  # follow app logs
curl -s localhost:3000/api/health   # app, database, storage and Redis health
git pull && deploy/scripts/deploy.sh   # deploy a new version
```

Every morning, open Grafana and do the 5-minute [morning check](monitoring/README.md#the-morning-check). Alerts link
to [monitoring/RUNBOOK.md](monitoring/RUNBOOK.md).

Data lives in Docker volumes (`postgres_data`, `app_data`, `redis_data`, `ollama_data`) on the VM's boot volume.
Off-site backups arrive in a later phase (Oracle Object Storage's free 20 GB, or Backblaze B2); until then, don't run `docker compose down -v`, which deletes them.

## Coming next

Synthetic traffic bots, off-site backups with restore tests, staging, CI/CD with security scans, SLOs set from the
monitoring baseline, fuller incident runbooks,
and the approval-gated self-healing agent.
