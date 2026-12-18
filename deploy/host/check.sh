#!/usr/bin/env bash
# Read-only audit of the hardening. Prints PASS/FAIL per control; exits non-zero if anything fails.
# Usage: sudo deploy/host/check.sh
set -uo pipefail
fail=0
check() { if eval "$2" >/dev/null 2>&1; then echo "PASS  $1"; else echo "FAIL  $1"; fail=1; fi; }

check "SSH password login disabled"     "sshd -T | grep -qx 'passwordauthentication no'"
check "SSH root login disabled"         "sshd -T | grep -qx 'permitrootlogin no'"
check "Firewall active, default deny"   "ufw status verbose | grep -q 'Status: active' && ufw status verbose | grep -q 'deny (incoming)'"
check "Only SSH (+ internal node-exporter) allowed inbound" "! ufw status | grep ALLOW | grep -v '^22/tcp' | grep -v '^172\\.30\\.20\\.1 9100/tcp .*172\\.30\\.20\\.0/24'"
check "Grafana and Prometheus not on any host port" "! docker ps --format '{{.Names}} {{.Ports}}' | grep -E '(grafana|prometheus|loki|alertmanager).*->'"
check "fail2ban sshd jail running"      "fail2ban-client status sshd"
check "Unattended upgrades enabled"     "systemctl is-enabled unattended-upgrades"
check "Containers blocked from metadata" "iptables -C DOCKER-USER -d 169.254.0.0/16 -j DROP"
check "Docker log rotation configured"  "grep -q max-size /etc/docker/daemon.json"
check "No container port open publicly" "! docker ps --format '{{.Ports}}' | grep -E '0\\.0\\.0\\.0:|\\[::\\]:'"
check "deploy/.env not world-readable"  "[ \"\$(stat -c %a \"\$(dirname \"\$0\")/../.env\")\" = 600 ]"
check "deploy/.env not tracked by git"  "! git -C \"\$(dirname \"\$0\")/../..\" ls-files --error-unmatch deploy/.env"

exit $fail
