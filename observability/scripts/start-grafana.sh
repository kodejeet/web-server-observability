#!/usr/bin/env bash
# Start the local Grafana dashboard from a distribution package or extracted binary.
set -euo pipefail
umask 077
repo_dir=$(cd -- "$(dirname -- "$0")/.." && pwd)
stack_dir=${SHORTY_STACK_DIR:-"$HOME/.local/share/shorty-stack"}
grafana_home=${GRAFANA_HOME:-"$stack_dir/grafana/usr/share/grafana"}
state="$stack_dir/grafana-state"
binary="$grafana_home/bin/grafana"
if [[ ! -x "$binary" ]]; then
  echo "Set GRAFANA_HOME to the Grafana distribution directory containing bin/grafana." >&2
  exit 1
fi
mkdir -p "$state"/{data,logs,plugins,dashboards,provisioning/{datasources,dashboards,alerting,plugins,access-control}}
if [[ ! -s "$state/admin-password" ]]; then
  openssl rand -hex 24 > "$state/admin-password"
fi
ln -sfn "$repo_dir/grafana-dashboard.json" "$state/dashboards/shorty.json"
cat > "$state/provisioning/datasources/shorty.yml" <<'YAML'
apiVersion: 1
datasources:
  - name: Prometheus
    uid: prometheus
    type: prometheus
    access: proxy
    url: http://127.0.0.1:9090
    isDefault: true
    jsonData:
      timeInterval: 5s
YAML
cat > "$state/provisioning/dashboards/shorty.yml" <<YAML
apiVersion: 1
providers:
  - name: Shorty
    type: file
    folder: Shorty
    options:
      path: "$state/dashboards"
YAML
cat > "$state/grafana.ini" <<INI
[paths]
data = $state/data
logs = $state/logs
plugins = $state/plugins
provisioning = $state/provisioning
[server]
http_addr = 127.0.0.1
http_port = 3000
[security]
admin_password = \$__file{$state/admin-password}
[analytics]
reporting_enabled = false
check_for_updates = false
check_for_plugin_updates = false
[plugins]
preinstall_disabled = true
INI
if pm2 describe shorty-grafana > /dev/null 2>&1; then
  pm2 restart shorty-grafana
else
  pm2 start "$binary" --name shorty-grafana --interpreter none -- server --homepath "$grafana_home" --config "$state/grafana.ini"
fi
if ! curl --silent --show-error --fail --retry 30 --retry-delay 1 --retry-connrefused \
  --max-time 2 --output /dev/null http://127.0.0.1:3000/api/health; then
  echo "Check pm2 logs shorty-grafana for startup errors." >&2
  exit 1
fi
echo "Dashboard: http://127.0.0.1:3000/d/shorty-observability"
echo "Local admin password file: $state/admin-password"
