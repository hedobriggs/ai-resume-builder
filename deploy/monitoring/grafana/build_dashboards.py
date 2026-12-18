#!/usr/bin/env python3
"""Generates the Grafana dashboards in deploy/monitoring/grafana/dashboards/.

The JSON files are committed, so Grafana needs nothing but them. Edit this script and re-run it to change a dashboard:
    python3 deploy/monitoring/grafana/build_dashboards.py && pnpm format
`pnpm format` applies the repository's formatter, which CI checks. Dashboards are provisioned read-only; changes
made in the Grafana UI can't be saved over them.
"""

import json
from pathlib import Path

OUT = Path(__file__).resolve().parent / "dashboards"
PROM = {"type": "prometheus", "uid": "prometheus"}
LOKI = {"type": "loki", "uid": "loki"}
APPDB = {"type": "grafana-postgresql-datasource", "uid": "appdb"}

# Status colours are reserved for state (ok / warning / critical); series identity uses Grafana's palette.
GREEN, AMBER, RED, BLUE = "green", "#FF9830", "red", "blue"


class Board:
    def __init__(self, uid, title, description, tags, time_from="now-24h", refresh="1m"):
        self.uid, self.title, self.description = uid, title, description
        self.tags, self.time_from, self.refresh = tags, time_from, refresh
        self.panels, self.y, self.next_id = [], 0, 1
        self.links = []

    def _add(self, panel, w, h, x):
        panel["id"] = self.next_id
        self.next_id += 1
        panel["gridPos"] = {"x": x, "y": self.y, "w": w, "h": h}
        self.panels.append(panel)

    def row(self, title):
        self._add({"type": "row", "title": title, "collapsed": False, "panels": []}, 24, 1, 0)
        self.y += 1

    def line(self, panels, h):
        """Lays out (panel, width) pairs left to right on one grid row."""
        x = 0
        for panel, w in panels:
            self._add(panel, w, h, x)
            x += w
        self.y += h

    def json(self):
        return {
            "uid": self.uid,
            "title": self.title,
            "description": self.description,
            "tags": self.tags,
            "editable": False,
            "graphTooltip": 1,
            "schemaVersion": 41,
            "timezone": "browser",
            "time": {"from": self.time_from, "to": "now"},
            "refresh": self.refresh,
            "links": self.links,
            "templating": {"list": []},
            "annotations": {"list": []},
            "panels": self.panels,
        }


def prom(expr, legend="", instant=False, ref="A", interval="", fmt="time_series"):
    target = {"datasource": PROM, "expr": expr, "legendFormat": legend, "refId": ref, "range": not instant,
              "instant": instant, "format": fmt}
    if interval:
        target["interval"] = interval
    return target


def thresholds(*steps):
    """steps: (value, colour) pairs; the first value is the base (None)."""
    return {"mode": "absolute", "steps": [{"value": v, "color": c} for v, c in steps]}


def stat(title, targets, unit="none", steps=((None, GREEN),), description="", mappings=None, decimals=None,
         color_mode="background", text_mode="value", graph=False, no_value="0"):
    defaults = {"unit": unit, "thresholds": thresholds(*steps), "color": {"mode": "thresholds"}, "noValue": no_value}
    if mappings:
        defaults["mappings"] = mappings
    if decimals is not None:
        defaults["decimals"] = decimals
    return {
        "type": "stat",
        "title": title,
        "description": description,
        "datasource": targets[0]["datasource"],
        "targets": targets,
        "fieldConfig": {"defaults": defaults, "overrides": []},
        "options": {
            "reduceOptions": {"calcs": ["lastNotNull"], "fields": "", "values": False},
            "colorMode": color_mode,
            "graphMode": "area" if graph else "none",
            "textMode": text_mode,
            "justifyMode": "center",
            "orientation": "auto",
            "showPercentChange": False,
        },
    }


UP_DOWN = [{"type": "value", "options": {"0": {"text": "DOWN", "color": RED}, "1": {"text": "UP", "color": GREEN}}}]
OK_FAIL = [{"type": "value", "options": {"0": {"text": "FAILING", "color": RED}, "1": {"text": "OK", "color": GREEN}}}]


def ts(title, targets, unit="none", description="", stack=False, min0=True, max_=None, overrides=None, legend=True,
       fill=10, steps=None, bars=False):
    custom = {
        "drawStyle": "bars" if bars else "line",
        "lineWidth": 2,
        "fillOpacity": 60 if bars else fill,
        "showPoints": "never",
        "spanNulls": False,
        "stacking": {"mode": "normal" if stack else "none", "group": "A"},
        "axisSoftMin": 0 if min0 else None,
        "gradientMode": "none",
    }
    defaults = {"unit": unit, "custom": custom, "color": {"mode": "palette-classic"}}
    if max_ is not None:
        defaults["max"] = max_
    if steps:
        defaults["thresholds"] = thresholds(*steps)
        custom["thresholdsStyle"] = {"mode": "dashed"}
    return {
        "type": "timeseries",
        "title": title,
        "description": description,
        "datasource": targets[0]["datasource"],
        "targets": targets,
        "fieldConfig": {"defaults": defaults, "overrides": overrides or []},
        "options": {
            "legend": {"showLegend": legend, "displayMode": "list", "placement": "bottom", "calcs": []},
            "tooltip": {"mode": "multi", "sort": "desc"},
        },
    }


def fixed_colour(name, colour):
    return {"matcher": {"id": "byName", "options": name},
            "properties": [{"id": "color", "value": {"mode": "fixed", "fixedColor": colour}}]}


def logs(title, expr, description=""):
    return {
        "type": "logs",
        "title": title,
        "description": description,
        "datasource": LOKI,
        "targets": [{"datasource": LOKI, "expr": expr, "refId": "A", "queryType": "range"}],
        "options": {"showTime": True, "wrapLogMessage": True, "sortOrder": "Descending", "enableLogDetails": True,
                    "dedupStrategy": "none", "prettifyLogMessage": False},
    }


def sql(raw, fmt="time_series", ref="A"):
    return {"datasource": APPDB, "rawSql": raw, "format": fmt, "rawQuery": True, "editorMode": "code", "refId": ref}


def table(title, targets, description="", transformations=None, overrides=None):
    return {
        "type": "table",
        "title": title,
        "description": description,
        "datasource": targets[0]["datasource"],
        "targets": targets,
        "transformations": transformations or [],
        "fieldConfig": {"defaults": {"custom": {"align": "auto", "cellOptions": {"type": "auto"}}},
                        "overrides": overrides or []},
        "options": {"showHeader": True, "cellHeight": "sm", "footer": {"show": False}},
    }


def text(title, content):
    return {"type": "text", "title": title, "options": {"mode": "markdown", "content": content}}


# Shared expressions --------------------------------------------------------------------------------------------
REQ = "loki_process_custom_gateway_requests_total"
DUR = "loki_process_custom_gateway_request_duration_seconds_bucket"
FAILED_LOGIN = f'{REQ}{{route=~"login|login_2fa",status=~"401|403"}}'
OK_LOGIN = f'{REQ}{{route=~"login|login_2fa",status=~"2.."}}'
ROOT_FS = 'node_filesystem_avail_bytes{mountpoint="/",fstype!~"tmpfs|overlay|squashfs"}'
ROOT_FS_SIZE = 'node_filesystem_size_bytes{mountpoint="/",fstype!~"tmpfs|overlay|squashfs"}'
FIRING = 'ALERTS{alertstate="firing",alertname!="Watchdog"}'

LINKS = [
    {"title": "Dashboards", "type": "dashboards", "tags": ["ai-resume-builder"], "asDropdown": True,
     "includeVars": False, "keepTime": True},
]


def morning_check():
    b = Board("morning-check", "Morning check",
              "Start here every morning: is everything up, did anything happen overnight, is anything trending badly?",
              ["ai-resume-builder", "morning"], time_from="now-24h")
    b.links = LINKS

    b.row("1. Is it up right now?")
    b.line([
        (stat("Public site", [prom('min(probe_success{probe="public_site"})', instant=True)],
              steps=((None, RED), (1, GREEN)), mappings=UP_DOWN, no_value="NO DATA",
              description="Probe from the VM, out through the internet and Cloudflare, back through the tunnel."), 4),
        (stat("App health", [prom('min(probe_success{probe="app_health"})', instant=True)],
              steps=((None, RED), (1, GREEN)), mappings=UP_DOWN, no_value="NO DATA",
              description="/api/health: database, storage and Redis."), 4),
        (stat("AI generation", [prom('min(probe_success{probe="ai_generate"})', instant=True)],
              steps=((None, RED), (1, GREEN)), mappings=OK_FAIL, no_value="NO DATA",
              description="The model generated a token in the last 5-minute synthetic check."), 4),
        (stat("Tunnel connections", [prom("max(cloudflared_tunnel_ha_connections)", instant=True)],
              steps=((None, RED), (1, AMBER), (2, GREEN)), no_value="0",
              description="cloudflared normally keeps 4 connections to Cloudflare. 0 means the site is offline."), 4),
        (stat("Firing alerts", [prom(f"count({FIRING}) or vector(0)", instant=True)],
              steps=((None, GREEN), (1, RED)),
              description="Alerts firing right now (the always-on Watchdog heartbeat excluded)."), 4),
        (stat("Scrape targets down", [prom("count(up == 0) or vector(0)", instant=True)],
              steps=((None, GREEN), (1, AMBER)),
              description="Anything Prometheus can't collect from. Non-zero means part of this dashboard is blind."), 4),
    ], 4)

    b.line([
        (table("Firing alerts", [prom(FIRING, instant=True, fmt="table")],
               description="Each alert has a runbook link in its email and in deploy/monitoring/RUNBOOK.md.",
               transformations=[
                   {"id": "organize", "options": {
                       "excludeByName": {"Time": True, "Value": True, "__name__": True, "alertstate": True,
                                         "env": True, "job": True, "instance": True},
                       "indexByName": {"severity": 0, "alertname": 1}}},
               ]), 24),
    ], 6)

    b.row("2. What happened in the last 24 hours?")
    b.line([
        (stat("Requests (24h)", [prom(f"sum(increase({REQ}[24h]))", instant=True)], unit="short", decimals=0,
              steps=((None, BLUE),), color_mode="none",
              description="Every request through the gateway, including synthetic traffic."), 4),
        (stat("5xx errors (24h)", [prom(f'sum(increase({REQ}{{status=~"5.."}}[24h])) or vector(0)', instant=True)],
              unit="short", decimals=0, steps=((None, GREEN), (1, AMBER), (50, RED))), 4),
        (stat("Successful sign-ins (24h)", [prom(f"sum(increase({OK_LOGIN}[24h])) or vector(0)", instant=True)],
              unit="short", decimals=0, steps=((None, BLUE),), color_mode="none"), 4),
        (stat("Failed sign-ins (24h)", [prom(f"sum(increase({FAILED_LOGIN}[24h])) or vector(0)", instant=True)],
              unit="short", decimals=0, steps=((None, GREEN), (10, AMBER), (50, RED)),
              description="401/403 from the sign-in endpoints. A handful is typos; dozens is guessing."), 4),
        (stat("App error log lines (24h)",
              [prom("sum(increase(loki_process_custom_app_error_lines_total[24h])) or vector(0)", instant=True)],
              unit="short", decimals=0, steps=((None, GREEN), (1, AMBER), (100, RED))), 4),
        (stat("Container restarts (24h)",
              [prom('sum(changes(container_start_time_seconds{service!=""}[24h])) or vector(0)', instant=True)],
              unit="short", decimals=0, steps=((None, GREEN), (1, AMBER), (5, RED)),
              description="Includes restarts from your own deploys."), 4),
    ], 4)

    b.line([
        (ts("Requests by status", [prom(f'sum by (code) (label_replace(rate({REQ}[5m]), "code", "${{1}}xx", "status", "(.).."))',
                                        "{{code}}")], unit="reqps", stack=True,
            overrides=[fixed_colour("2xx", "green"), fixed_colour("3xx", "blue"), fixed_colour("4xx", AMBER),
                       fixed_colour("5xx", "red")]), 12),
        (ts("Sign-ins", [prom(f"sum(increase({OK_LOGIN}[1h]))", "successful"),
                         prom(f"sum(increase({FAILED_LOGIN}[1h]))", "failed", ref="B")],
            unit="short",
            overrides=[fixed_colour("successful", "green"), fixed_colour("failed", "red")],
            description="Rolling one-hour count at each point, from the gateway log."), 12),
    ], 8)

    b.row("3. Is anything trending the wrong way?")
    b.line([
        (stat("CPU now", [prom('1 - avg(rate(node_cpu_seconds_total{mode="idle"}[5m]))', instant=True)],
              unit="percentunit", decimals=0, steps=((None, GREEN), (0.7, AMBER), (0.9, RED)), graph=True), 4),
        (stat("Memory available", [prom("node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes", instant=True)],
              unit="percentunit", decimals=0, steps=((None, RED), (0.1, AMBER), (0.25, GREEN))), 4),
        (stat("Disk free (/)", [prom(f"{ROOT_FS} / {ROOT_FS_SIZE}", instant=True)], unit="percentunit", decimals=0,
              steps=((None, RED), (0.05, AMBER), (0.15, GREEN))), 4),
        (stat("AI latency (1 token)", [prom('probe_duration_seconds{probe="ai_generate"}', instant=True)], unit="s",
              decimals=1, steps=((None, GREEN), (20, AMBER), (60, RED)),
              description="Time for the synthetic generation. Includes loading the model if it had been unloaded."), 4),
        (stat("p95 page/API latency (1h)",
              [prom(f'histogram_quantile(0.95, sum by (le) (rate({DUR}{{route!~"ai|export"}}[1h])))', instant=True)],
              unit="s", decimals=2, steps=((None, GREEN), (1, AMBER), (3, RED)),
              description="Excludes AI and PDF/DOCX export, which are slow by nature. Not an SLO yet: watch the "
                          "baseline for 1-2 weeks first."), 4),
        (stat("Uptime (VM)", [prom("time() - node_boot_time_seconds", instant=True)], unit="s", decimals=0,
              steps=((None, AMBER), (3600, GREEN)), color_mode="none",
              description="Short uptime means a reboot (security updates reboot at 04:00 when needed)."), 4),
    ], 4)

    b.line([
        (ts("CPU and memory used (VM)", [
            prom('1 - avg(rate(node_cpu_seconds_total{mode="idle"}[5m]))', "CPU"),
            prom("1 - node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes", "Memory", ref="B")],
            unit="percentunit", max_=1), 12),
        (ts("Memory by container", [prom('sum by (service) (container_memory_working_set_bytes{service!=""})',
                                         "{{service}}")], unit="bytes", stack=True, fill=30), 12),
    ], 8)

    b.line([
        (text("Morning routine", MORNING_TEXT), 24),
    ], 6)
    return b


MORNING_TEXT = """\
**Every morning (5 minutes).** Work top to bottom; the full routine and what to do about each finding is in
`deploy/monitoring/README.md` and `deploy/monitoring/RUNBOOK.md`.

1. **Row 1 all green?** Anything red: open its alert's runbook entry first, before reading anything else.
2. **Firing alerts table empty?** If not, acknowledge each one: fix it, or silence it in Alertmanager with a reason.
3. **Overnight:** any 5xx, failed sign-ins, app errors or restarts? Drill into *App, traffic & logins* or *AI & Ollama*.
4. **Trends:** disk, memory and AI latency. Note the numbers in your ops log; after 1-2 weeks they become the SLO baseline.
5. **Phone check:** confirm last night's alerts (if any) reached both email and the ntfy app.
"""


def host_and_containers():
    b = Board("host-containers", "Host & containers", "The Oracle VM and every container on it.",
              ["ai-resume-builder", "infra"], time_from="now-6h")
    b.links = LINKS

    b.row("VM")
    b.line([
        (ts("CPU by mode", [prom('sum by (mode) (rate(node_cpu_seconds_total{mode!="idle"}[5m])) / '
                                 'scalar(count(count by (cpu) (node_cpu_seconds_total)))', "{{mode}}")],
            unit="percentunit", stack=True, max_=1, fill=30), 8),
        (ts("Load average", [prom("node_load1", "1m"), prom("node_load5", "5m", ref="B"),
                             prom("node_load15", "15m", ref="C"),
                             prom("count(count by (cpu) (node_cpu_seconds_total))", "cores", ref="D")],
            description="Above the core count means work is queueing for the CPU."), 8),
        (ts("Memory", [prom("node_memory_MemTotal_bytes - node_memory_MemAvailable_bytes", "used"),
                       prom("node_memory_MemAvailable_bytes", "available", ref="B")], unit="bytes", stack=True,
            fill=30), 8),
    ], 8)
    b.line([
        (ts("Disk free (/)", [prom(f"{ROOT_FS} / {ROOT_FS_SIZE}", "free")], unit="percentunit", max_=1,
            steps=((None, RED), (0.05, AMBER), (0.15, "transparent"))), 8),
        (ts("Disk I/O", [prom('sum by (device) (rate(node_disk_read_bytes_total{device!~"loop.*"}[5m]))', "read {{device}}"),
                         prom('sum by (device) (rate(node_disk_written_bytes_total{device!~"loop.*"}[5m]))',
                              "write {{device}}", ref="B")], unit="Bps"), 8),
        (ts("Network", [prom('sum(rate(node_network_receive_bytes_total{device!~"lo|veth.*|br-.*|docker.*"}[5m]))', "in"),
                        prom('sum(rate(node_network_transmit_bytes_total{device!~"lo|veth.*|br-.*|docker.*"}[5m]))',
                             "out", ref="B")], unit="Bps",
            description="Oracle Always Free includes 10 TB of outbound data a month."), 8),
    ], 8)

    b.row("Containers")
    b.line([
        (ts("CPU by container", [prom('sum by (service) (rate(container_cpu_usage_seconds_total{service!=""}[5m]))',
                                      "{{service}}")], unit="short",
            description="In cores. Ollama is capped at 3 of the VM's 4."), 12),
        (ts("Memory by container, as share of its limit",
            [prom('max by (service) (container_memory_working_set_bytes{service!=""}) / '
                  'max by (service) (container_spec_memory_limit_bytes{service!=""} > 0)', "{{service}}")],
            unit="percentunit", max_=1, steps=((None, "transparent"), (0.9, RED))), 12),
    ], 9)
    b.line([
        (table("Containers", [
            prom('max by (service) (time() - container_start_time_seconds{service!=""})', instant=True, ref="A",
                 fmt="table"),
            prom('max by (service) (container_memory_working_set_bytes{service!=""})', instant=True, ref="B",
                 fmt="table"),
            prom('max by (service) (container_spec_memory_limit_bytes{service!=""} > 0)', instant=True, ref="C",
                 fmt="table"),
            prom('sum by (service) (rate(container_cpu_usage_seconds_total{service!=""}[5m]))', instant=True, ref="D",
                 fmt="table"),
            prom('sum by (service) (changes(container_start_time_seconds{service!=""}[24h]))', instant=True, ref="E",
                 fmt="table")],
            transformations=[
                {"id": "merge", "options": {}},
                {"id": "organize", "options": {"excludeByName": {"Time": True}, "renameByName": {
                    "Value #A": "Up for", "Value #B": "Memory", "Value #C": "Memory limit", "Value #D": "CPU (cores)",
                    "Value #E": "Restarts (24h)", "service": "Service"}}},
            ],
            overrides=[
                {"matcher": {"id": "byName", "options": "Up for"}, "properties": [{"id": "unit", "value": "s"}]},
                {"matcher": {"id": "byName", "options": "Memory"}, "properties": [{"id": "unit", "value": "bytes"}]},
                {"matcher": {"id": "byName", "options": "Memory limit"},
                 "properties": [{"id": "unit", "value": "bytes"}]},
                {"matcher": {"id": "byName", "options": "CPU (cores)"}, "properties": [{"id": "decimals", "value": 2}]},
            ]), 24),
    ], 10)

    b.row("Database and tunnel")
    b.line([
        (ts("Postgres connections", [prom("sum by (state) (pg_stat_activity_count)", "{{state}}"),
                                     prom("max(pg_settings_max_connections)", "max", ref="B")]), 8),
        (ts("Postgres database size", [prom('pg_database_size_bytes{datname="resume"}', "resume")], unit="bytes"), 8),
        (ts("Tunnel connections", [prom("max(cloudflared_tunnel_ha_connections)", "connections")],
            steps=((None, RED), (1, AMBER), (2, "transparent"))), 8),
    ], 8)

    b.row("Monitoring stack")
    b.line([
        (table("Scrape targets", [prom("up", instant=True, fmt="table")], transformations=[
            {"id": "organize", "options": {"excludeByName": {"Time": True, "__name__": True, "env": True},
                                           "renameByName": {"Value": "up"}}}],
            overrides=[{"matcher": {"id": "byName", "options": "up"}, "properties": [
                {"id": "mappings", "value": UP_DOWN},
                {"id": "custom.cellOptions", "value": {"type": "color-background"}}]}]), 12),
        (ts("Prometheus storage", [prom("prometheus_tsdb_storage_blocks_bytes + prometheus_tsdb_head_chunks_storage_size_bytes", "TSDB on disk")],
            unit="bytes", description="Capped by PROMETHEUS_RETENTION_SIZE (default 8 GB)."), 12),
    ], 8)
    return b


def app_and_logins():
    b = Board("app-logins", "App, traffic & logins", "Visitor traffic, errors, latency and sign-in activity.",
              ["ai-resume-builder", "app"], time_from="now-24h")
    b.links = LINKS

    b.row("Traffic")
    b.line([
        (ts("Requests by route", [prom(f"sum by (route) (rate({REQ}[5m]))", "{{route}}")], unit="reqps",
            stack=True, fill=30), 12),
        (ts("Error ratio (5xx / all)", [prom(f'sum(rate({REQ}{{status=~"5.."}}[10m])) / sum(rate({REQ}[10m]))',
                                             "5xx ratio")], unit="percentunit",
            steps=((None, "transparent"), (0.05, RED)),
            description="Alert AppHighErrorRate fires above 5% for 10 minutes (with at least 20 requests)."), 12),
    ], 8)
    b.line([
        (ts("Latency p50 / p95 (excluding AI and exports)", [
            prom(f'histogram_quantile(0.5, sum by (le) (rate({DUR}{{route!~"ai|export"}}[5m])))', "p50"),
            prom(f'histogram_quantile(0.95, sum by (le) (rate({DUR}{{route!~"ai|export"}}[5m])))', "p95", ref="B")],
            unit="s"), 12),
        (ts("Latency p95 by route", [
            prom(f"histogram_quantile(0.95, sum by (le, route) (rate({DUR}[15m])))", "{{route}}")], unit="s"), 12),
    ], 8)

    b.row("Sign-ins and sign-ups")
    b.line([
        (ts("Sign-in outcomes", [
            prom(f"sum(increase({OK_LOGIN}[1h]))", "successful"),
            prom(f"sum(increase({FAILED_LOGIN}[1h]))", "failed (401/403)", ref="B"),
            prom(f'sum(increase({REQ}{{route=~"login|login_2fa",status="429"}}[1h]))', "rate-limited (429)", ref="C")], unit="short",
            overrides=[fixed_colour("successful", "green"), fixed_colour("failed (401/403)", "red"),
                       fixed_colour("rate-limited (429)", AMBER)],
            description="Rolling one-hour count at each point, from the gateway log."), 12),
        (ts("New sessions and sign-ups (database)", [
            sql("SELECT $__timeGroupAlias(created_at, '1h', 0), count(*) AS \"new sessions\" FROM session "
                "WHERE $__timeFilter(created_at) GROUP BY 1 ORDER BY 1"),
            sql("SELECT $__timeGroupAlias(created_at, '1h', 0), count(*) AS \"new accounts\" FROM \"user\" "
                "WHERE $__timeFilter(created_at) GROUP BY 1 ORDER BY 1", ref="B")],
            unit="short", bars=True,
            description="Every sign-in method (password, OAuth, passkey) creates a session row."), 12),
    ], 8)
    b.line([
        (stat("Accounts", [sql('SELECT count(*) FROM "user"', fmt="table")], steps=((None, BLUE),), color_mode="none"),
         4),
        (stat("Active users (24h)", [sql("SELECT count(*) FROM \"user\" WHERE last_active_at > now() - interval '24 hours'",
                                         fmt="table")], steps=((None, BLUE),), color_mode="none"), 4),
        (stat("Accounts with 2FA", [sql('SELECT count(*) FILTER (WHERE two_factor_enabled) FROM "user"', fmt="table")],
              steps=((None, BLUE),), color_mode="none"), 4),
        (table("Failed sign-ins by source IP (top 10, selected range)", [{
            "datasource": LOKI, "refId": "A", "queryType": "instant", "instant": True, "range": False,
            "expr": 'topk(10, sum by (client, country) (count_over_time({service="gateway", route=~"login|login_2fa"} '
                    '| json | status=~"401|403" [$__range])))'}],
            transformations=[{"id": "labelsToFields", "options": {"mode": "columns"}},
                             {"id": "organize", "options": {"excludeByName": {"Time": True},
                                                            "renameByName": {"Value #A": "failed", "Value": "failed"}}}],
            description="IP and country come from Cloudflare (CF-Connecting-IP, CF-IPCountry). Block persistent "
                        "offenders in Cloudflare > Security > WAF > Tools."), 12),
    ], 8)

    b.row("Logs")
    b.line([
        (logs("App errors", '{service="app"} |~ "(?i)(error|exception|unhandled|failed)"'), 24),
    ], 10)
    b.line([
        (logs("Failed sign-ins (gateway)", '{service="gateway", route=~"login|login_2fa"} | json | status=~"401|403|429"'),
         12),
        (logs("Server errors (gateway 5xx)", '{service="gateway"} | json | status=~"5.."'), 12),
    ], 10)
    return b


def ai_ollama():
    b = Board("ai-ollama", "AI & Ollama", "Is the local model up, loaded and fast enough? How much is it used?",
              ["ai-resume-builder", "ai"], time_from="now-24h")
    b.links = LINKS

    b.row("Health")
    b.line([
        (stat("Ollama API", [prom('min(probe_success{probe="ollama_api"})', instant=True)],
              steps=((None, RED), (1, GREEN)), mappings=UP_DOWN, no_value="NO DATA"), 4),
        (stat("Model in memory", [prom('min(probe_success{probe="ollama_model_loaded"})', instant=True)],
              steps=((None, AMBER), (1, GREEN)),
              mappings=[{"type": "value", "options": {"0": {"text": "UNLOADED", "color": AMBER},
                                                       "1": {"text": "LOADED", "color": GREEN}}}],
              no_value="NO DATA",
              description="Unloaded after 30 minutes idle; the first request afterwards is slower. Not an error."), 4),
        (stat("Synthetic generation", [prom('min(probe_success{probe="ai_generate"})', instant=True)],
              steps=((None, RED), (1, GREEN)), mappings=OK_FAIL, no_value="NO DATA"), 4),
        (stat("Generation latency", [prom('probe_duration_seconds{probe="ai_generate"}', instant=True)], unit="s",
              decimals=1, steps=((None, GREEN), (20, AMBER), (60, RED))), 4),
        (stat("Ollama 5xx (24h)", [prom('sum(increase(loki_process_custom_ollama_requests_total{status=~"5.."}[24h])) '
                                        'or vector(0)', instant=True)], decimals=0,
              steps=((None, GREEN), (1, AMBER), (10, RED))), 4),
        (stat("Requests over 1 minute (24h)",
              [prom("sum(increase(loki_process_custom_ollama_requests_over_1m_total[24h])) or vector(0)", instant=True)],
              decimals=0, steps=((None, GREEN), (1, AMBER), (10, RED)),
              description="Ollama requests (real users, not probes) that took a minute or more."), 4),
    ], 4)

    b.line([
        (ts("Synthetic generation latency", [prom('probe_duration_seconds{probe="ai_generate"}', "1-token generation")],
            unit="s", steps=((None, "transparent"), (60, RED)),
            description="Every 5 minutes. Spikes are usually model reloads or CPU contention with real AI requests."),
         12),
        (ts("Ollama requests by endpoint", [
            prom('sum by (path) (increase(loki_process_custom_ollama_requests_total{path=~"/api/(chat|generate|embed|embeddings)"}[1h]))',
                 "{{path}}")], stack=True,
            description="Rolling one-hour count. Includes the synthetic probe's 12 generate calls an hour."), 12),
    ], 8)

    b.row("Resources")
    b.line([
        (ts("Ollama CPU", [prom('sum(rate(container_cpu_usage_seconds_total{service="ollama"}[2m]))', "cores used"),
                           prom('max(container_spec_cpu_quota{service="ollama"} / container_spec_cpu_period{service="ollama"})',
                                "limit", ref="B")]), 12),
        (ts("Ollama memory", [prom('max(container_memory_working_set_bytes{service="ollama"})', "used"),
                              prom('max(container_spec_memory_limit_bytes{service="ollama"})', "limit", ref="B")],
            unit="bytes"), 12),
    ], 8)

    b.row("Usage (app database)")
    b.line([
        (ts("AI requests by feature", [
            sql("SELECT $__timeGroupAlias(created_at, '1h', 0), action AS metric, count(*) AS value FROM ai_request "
                "WHERE $__timeFilter(created_at) GROUP BY 1, 2 ORDER BY 1")],
            bars=True, stack=True, description="From the app's ai_request table, per hour."), 12),
        (table("AI requests by model (selected range)", [
            sql("SELECT provider, model, count(*) AS requests, count(DISTINCT user_id) AS users FROM ai_request "
                "WHERE $__timeFilter(created_at) GROUP BY 1, 2 ORDER BY 3 DESC", fmt="table")]), 12),
    ], 8)

    b.row("Logs")
    b.line([(logs("Ollama logs", '{service="ollama"} != "/api/version" != "/api/ps"'), 24)], 10)
    return b


def main():
    OUT.mkdir(exist_ok=True)
    for name, board in [("morning-check", morning_check()), ("host-containers", host_and_containers()),
                        ("app-logins", app_and_logins()), ("ai-ollama", ai_ollama())]:
        (OUT / f"{name}.json").write_text(json.dumps(board.json(), indent="\t") + "\n")
        print(f"wrote {name}.json ({len(board.panels)} panels)")


if __name__ == "__main__":
    main()
