#!/usr/bin/env bash
# One-time hardening for the Oracle Cloud VM (Canonical Ubuntu 24.04, aarch64). Also works on any Ubuntu 24.04 host.
# Run ON THE VM as the default "ubuntu" user, with a second SSH session kept open as a safety net:
#   sudo SSH_ALLOWED_CIDR=<your-home-ip>/32 ADMIN_USER=$USER deploy/host/harden.sh
# Find your home IP with: curl -s https://ifconfig.me   (from your laptop, not the VM)
#
# What it does (each step is idempotent, safe to re-run):
#   1. Automatic security updates, with a reboot window at 04:00 if a kernel update needs it.
#   2. SSH: key-only login, no root login, only ADMIN_USER may log in.
#   3. Firewall (ufw): deny all inbound except SSH from SSH_ALLOWED_CIDR. The site needs no inbound
#      port at all, because cloudflared makes an outbound connection to Cloudflare. Oracle's own
#      iptables rules (iptables-persistent) are replaced by ufw, since the two conflict. One internal
#      exception: Prometheus (monitoring network 172.30.20.0/24) may reach node-exporter on port 9100.
#   4. fail2ban for SSH.
#   5. Docker daemon: log rotation, no-new-privileges by default, live-restore, and a rule that stops
#      containers reaching the cloud metadata service (169.254.0.0/16), so a bug in the app can't
#      be used to steal the VM's cloud credentials.
#   6. Kernel network hardening via sysctl.
set -euo pipefail

: "${SSH_ALLOWED_CIDR:?Set SSH_ALLOWED_CIDR to the address you SSH from, e.g. SSH_ALLOWED_CIDR=203.0.113.7/32}"
: "${ADMIN_USER:?Set ADMIN_USER to the account you SSH in with}"
[[ $EUID -eq 0 ]] || { echo "Run with sudo." >&2; exit 1; }

admin_home="$(getent passwd "$ADMIN_USER" | cut -d: -f6)"
[[ -n "$admin_home" ]] || { echo "User $ADMIN_USER does not exist." >&2; exit 1; }

# Safety guard: never turn off password login unless a key is already installed.
if ! grep -Eq '^(ssh-(ed25519|rsa)|ecdsa-sha2|sk-)' "$admin_home/.ssh/authorized_keys" 2>/dev/null; then
  echo "No SSH key in $admin_home/.ssh/authorized_keys. Run 'ssh-copy-id $ADMIN_USER@<server>' from your" >&2
  echo "laptop first, check that key login works, then re-run this script." >&2
  exit 1
fi

step() { printf '\n==> %s\n' "$*"; }

step "Installing packages"
apt-get update -q
# Oracle's Ubuntu images ship iptables-persistent with their own REJECT rules; ufw replaces it.
oracle_rules=false
if dpkg -s iptables-persistent >/dev/null 2>&1 || dpkg -s netfilter-persistent >/dev/null 2>&1; then
  oracle_rules=true
fi
DEBIAN_FRONTEND=noninteractive apt-get install -y -q unattended-upgrades apt-listchanges ufw fail2ban

step "1. Automatic security updates"
cat > /etc/apt/apt.conf.d/20auto-upgrades <<'CONF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
APT::Periodic::AutocleanInterval "7";
CONF
cat > /etc/apt/apt.conf.d/52resume-unattended <<'CONF'
Unattended-Upgrade::Automatic-Reboot "true";
Unattended-Upgrade::Automatic-Reboot-Time "04:00";
Unattended-Upgrade::Remove-Unused-Dependencies "true";
CONF
systemctl enable --now unattended-upgrades

step "2. SSH: key-only"
cat > /etc/ssh/sshd_config.d/10-hardening.conf <<CONF
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
PubkeyAuthentication yes
PermitEmptyPasswords no
X11Forwarding no
MaxAuthTries 3
LoginGraceTime 30
AllowUsers ${ADMIN_USER}
CONF
sshd -t
systemctl reload ssh 2>/dev/null || systemctl reload sshd

step "3. Firewall"
if $oracle_rules; then
  # Drop Oracle's live INPUT rules (they end in a blanket REJECT that would sit in front of ufw) and the
  # FORWARD REJECT that interferes with Docker. ufw below installs the replacement policy.
  iptables -P INPUT ACCEPT
  iptables -F INPUT
  iptables -D FORWARD -j REJECT --reject-with icmp-host-prohibited 2>/dev/null || true
fi
ufw --force reset >/dev/null
ufw default deny incoming
ufw default allow outgoing
ufw allow from "$SSH_ALLOWED_CIDR" to any port 22 proto tcp comment 'SSH from admin address only'
# node-exporter listens on the monitoring network's gateway address; only containers on that network may connect.
ufw allow from 172.30.20.0/24 to 172.30.20.1 port 9100 proto tcp comment 'Prometheus to node-exporter'
ufw --force enable
ufw status verbose

step "4. fail2ban"
cat > /etc/fail2ban/jail.d/sshd.local <<'CONF'
[sshd]
enabled = true
backend = systemd
maxretry = 5
findtime = 10m
bantime = 1h
CONF
systemctl enable --now fail2ban
systemctl restart fail2ban

step "5. Docker daemon defaults"
if command -v docker >/dev/null; then
  mkdir -p /etc/docker
  if [[ -s /etc/docker/daemon.json ]]; then
    cp /etc/docker/daemon.json "/etc/docker/daemon.json.bak.$(date +%s)"
  fi
  cat > /etc/docker/daemon.json <<'CONF'
{
  "log-driver": "json-file",
  "log-opts": { "max-size": "10m", "max-file": "5" },
  "no-new-privileges": true,
  "live-restore": true
}
CONF
  systemctl restart docker

  # Block containers from the cloud metadata service. Re-applied every time Docker starts.
  cat > /etc/systemd/system/docker-block-metadata.service <<'CONF'
[Unit]
Description=Block Docker containers from the cloud metadata service
After=docker.service
PartOf=docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/sh -c 'iptables -C DOCKER-USER -d 169.254.0.0/16 -j DROP 2>/dev/null || iptables -I DOCKER-USER -d 169.254.0.0/16 -j DROP'

[Install]
WantedBy=docker.service
CONF
  systemctl daemon-reload
  systemctl enable --now docker-block-metadata.service
else
  echo "Docker is not installed yet; install it (deploy/README.md step 2) and re-run this script."
fi

step "6. Kernel network hardening"
cat > /etc/sysctl.d/90-hardening.conf <<'CONF'
net.ipv4.conf.all.rp_filter = 1
net.ipv4.conf.default.rp_filter = 1
net.ipv4.conf.all.accept_redirects = 0
net.ipv4.conf.default.accept_redirects = 0
net.ipv6.conf.all.accept_redirects = 0
net.ipv4.conf.all.send_redirects = 0
net.ipv4.conf.all.accept_source_route = 0
net.ipv4.tcp_syncookies = 1
kernel.kptr_restrict = 2
kernel.dmesg_restrict = 1
CONF
sysctl --system >/dev/null

step "Done"
echo "Before closing this session, open a NEW SSH session with your key to confirm you can still log in."
