#!/usr/bin/env bash
# Start the Shorty stack on the laptop. All monitoring endpoints bind to loopback.
set -euo pipefail
obs=$(cd "$(dirname "$0")/.." && pwd)
app=${SHORTY_APP_DIR:-"$obs/../../web-server-url-shortener"}
stack=${SHORTY_STACK_DIR:-"$HOME/.local/share/shorty-stack"}

start() {
  local name=$1 executable=$2
  shift 2
  if pm2 describe "$name" >/dev/null 2>&1; then
    if ! [[ "$(pm2 pid "$name")" =~ ^[1-9][0-9]*$ ]]; then
      pm2 restart "$name" >/dev/null
    fi
  else
    pm2 start "$executable" --name "$name" "$@"
  fi
}
if [[ "${SHORTY_LOCAL_DB:-0}" == 1 ]]; then
  install -d -m 700 "$stack/mongo-data"
  start shorty-db "$stack/bin/mongod" --interpreter none -- --bind_ip 127.0.0.1 --port 27028 \
    --dbpath "$stack/mongo-data" --wiredTigerCacheSizeGB 0.25
  export MONGODB_URI=mongodb://127.0.0.1:27028 MONGODB_DB=shorty_local
fi
install -d -m 700 "$stack/nginx"
nginx_bin=$(command -v nginx || echo /usr/sbin/nginx)
"$nginx_bin" -t -p "$stack/nginx/" -c "$obs/nginx.conf"
start shorty-nginx "$nginx_bin" --interpreter none -- -p "$stack/nginx/" -c "$obs/nginx.conf" -g 'daemon off;'
(cd "$obs" && export NGINX_ACCESS_LOG="$stack/nginx/access.log" && start observability server.js)
(cd "$app" && start shorty app.js)
curl -fsS --retry 15 --retry-all-errors --retry-delay 1 --max-time 2 \
  -H 'Host: shorty.dpdns.org' http://127.0.0.1:8081/readyz >/dev/null
start shorty-tunnel "$(command -v cloudflared)" --interpreter none -- tunnel --metrics 127.0.0.1:20241 run shorty-laptop
if [[ -x "$stack/bin/prometheus" ]]; then
  install -d -m 700 "$stack/prometheus-data"
  start shorty-prometheus "$stack/bin/prometheus" --interpreter none -- --config.file "$obs/prometheus.yml" \
    --storage.tsdb.path "$stack/prometheus-data" --storage.tsdb.retention.time 7d \
    --storage.tsdb.retention.size 500MB --web.listen-address 127.0.0.1:9090
fi
if ! tmux has-session -t '=shorty-monitor' 2>/dev/null; then
  tmux new-session -d -s shorty-monitor -n requests -c "$obs" -x 132 -y 34 'exec node terminal.js'
fi
if ! tmux list-windows -t '=shorty-monitor' -F '#{window_name}' | grep -Fxq pm2; then
  tmux new-window -d -t '=shorty-monitor' -n pm2 'exec pm2 monit'
fi
if [[ -x "$stack/grafana/usr/share/grafana/bin/grafana" ]] && ! [[ "$(pm2 pid shorty-grafana)" =~ ^[1-9][0-9]*$ ]]; then
  "$obs/scripts/start-grafana.sh"
fi
