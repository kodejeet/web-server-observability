# Shorty observability

Shorty runs on the laptop. The named Cloudflare tunnel sends public requests for `shorty.dpdns.org` to the dedicated Nginx listener at `127.0.0.1:8081`. Nginx forwards to Express on port 8001. The collector reads this site's access log, receives Express observations, polls PM2 and scrapes the connector.

![Browser dashboard with sample traffic](screenshots/web.png)

## Run on the configured laptop

From this directory, run the following commands. The launcher expects Node 20+, installed dependencies in both checkouts, PM2, tmux, Nginx, cloudflared and the existing named tunnel credentials. Set `SHORTY_APP_DIR` if the shortener checkout is elsewhere.

```sh
npm ci
SHORTY_LOCAL_DB=1 ./scripts/start-local.sh
./scripts/start-grafana.sh
pm2 save
tmux attach -t shorty-monitor
```

For automatic recovery at user login on this laptop, install the included systemd user unit. Adjust its working directory if you move the checkout.

```sh
install -Dm644 scripts/shorty-stack.service ~/.config/systemd/user/shorty-stack.service
systemctl --user daemon-reload
systemctl --user enable --now shorty-stack.service
```

Switch between the custom monitor and PM2’s own monitor with Ctrl-B then N. Detach with Ctrl-B then D. Press 1 for requests, 2 for infrastructure, and P to freeze the feed. Open the [browser monitor](http://127.0.0.1:4000), [Prometheus](http://127.0.0.1:9090) or [Grafana dashboard](http://127.0.0.1:3000/d/shorty-observability) on the laptop.

![Terminal dashboard with sample traffic](screenshots/terminal.png)

The launcher uses MongoDB and Prometheus binaries under `~/.local/share/shorty-stack/bin`. Install MongoDB Community and Prometheus for your architecture there on a fresh machine. The latter starts with seven days of retention and a 500 MB size limit. Local MongoDB uses `127.0.0.1:27028/shorty_local` and stores its data in the private `mongo-data` directory. This database began empty after the configured Atlas hostname stopped resolving. For a fresh PM2 setup using the app's configured database, omit `SHORTY_LOCAL_DB`. Existing PM2 registrations retain their environment.

For Grafana OSS, extract the distribution and set `GRAFANA_HOME` to the directory containing `bin/grafana`, or use the launcher's default extracted Debian package directory. The script provisions the Prometheus data source and dashboard and stores the generated admin password in `~/.local/share/shorty-stack/grafana-state/admin-password`. [Grafana OSS downloads](https://grafana.com/grafana/download?edition=oss)

## Metrics and verification

| Source | Measurement |
| --- | --- |
| Express | Each completed response has an ID shared with its PM2 access log. App totals and HTTP histograms use these observations. Middleware reports duration and known body length. HEAD contributes zero bytes. Delivery is best effort. |
| Nginx | Dedicated proxy request, error and body-byte counters include failures before Express. A proxied request normally produces two feed rows and one app count. |
| PM2 | Process status, CPU, RSS and restarts refresh every five seconds. |
| cloudflared | The collector scrapes the pinned loopback metrics port 20241. The dashboard distinguishes unavailable metrics from zero connected edges. |

The API and WebSocket share port 4000. `/api/stats` includes a recent snapshot, and `/api/recent` returns recent events. Live counters reset on collector restart. Percentiles use the latest 5,000 timed observations. Prometheus scrapes the collector on port 9091 and stores history separately.

```sh
node --test
node scripts/verify-traffic.js
pm2 ls
curl -fsS -H 'Host: shorty.dpdns.org' http://127.0.0.1:8081/readyz
curl -fsS https://shorty.dpdns.org/readyz
```

The traffic check sends seven controlled public requests and matches method, path and status for every returned ID in both REST history and WebSocket events. The screenshots use loopback test traffic.

If the public site fails, first check the two readiness responses above. Inspect `pm2 logs shorty` for the app, `pm2 logs shorty-nginx` for the proxy and `pm2 logs shorty-tunnel` for the connector. The configured tunnel command is `cloudflared tunnel --metrics 127.0.0.1:20241 run shorty-laptop`. The launcher already starts it. The active hostname rule in `~/.cloudflared/config.yml` points to port 8081. The previous ingress configuration is backed up beside it as `config.before-shorty-loopback.yml`. The older `~/shorty` symlink is a system Nginx configuration file.

[Ten local infrastructure projects and their acceptance tests](ROADMAP.md)

## Verified on 7 December 2026

Seven public smoke requests matched seven Express observations. A separate signed-in flow matched all 14 HTTP responses by ID, method, path and status across PM2 logs, the WebSocket and REST history. One GET and one HEAD to the new short link produced one recorded click. Prometheus reported one creation and one redirect. The test account was removed.

Grafana returned finite samples for all 15 expressions across its 13 panels through the provisioned Prometheus data source. Cloudflare reported four healthy tunnel connections. The login service was enabled and started in the current session.

![Grafana showing Shorty traffic and process metrics](screenshots/grafana.png)
