#!/usr/bin/env bash
# One-time hardening for the home server (Ubuntu Server 24.04 LTS or Debian 12).
# Run as a normal user with sudo, ON THE SERVER, from a second SSH session kept open as a safety net:
#   sudo LAN_CIDR=192.168.1.0/24 ADMIN_USER=$USER deploy/host/harden.sh
#
# What it does (each step is idempotent, safe to re-run):
#   1. Automatic security updates, with a reboot window at 04:00 if a kernel update needs it.
#   2. SSH: key-only login, no root login, only ADMIN_USER may log in.
#   3. Firewall (ufw): deny all inbound except SSH from your home LAN. The site needs no inbound
#      port at all, because cloudflared makes an outbound connection to Cloudflare.
#   4. fail2ban for SSH.
#   5. Docker daemon: log rotation, no-new-privileges by default, live-restore.
#   6. Kernel network hardening via sysctl.
set -euo pipefail

: "${LAN_CIDR:?Set LAN_CIDR to your home network, e.g. LAN_CIDR=192.168.1.0/24}"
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
ufw --force reset >/dev/null
ufw default deny incoming
ufw default allow outgoing
ufw allow from "$LAN_CIDR" to any port 22 proto tcp comment 'SSH from home LAN only'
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
