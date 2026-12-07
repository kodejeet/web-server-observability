# Local Grafana

Start Prometheus on `127.0.0.1:9090` using the repository's `prometheus.yml`. Grafana reads Shorty and tunnel time series from that server. It listens on `127.0.0.1:3000`.

## First install on an amd64 laptop

Run these commands from the `observability` directory. They install Grafana OSS 13.3.2 below the current user's home directory. The checksum comes from Grafana's APT package index. [Grafana downloads](https://grafana.com/grafana/download?edition=oss)

```sh
stack_dir="$HOME/.local/share/shorty-stack"
package=$(mktemp)
curl -fL --retry 3 -o "$package" \
  https://storage.googleapis.com/grafana-downloads/grafana/release/13.3.2/grafana_13.3.2_44555861735_linux_amd64.deb
echo "ab62d8122404cc7510778d4f1c8cd7e8414b95f781a7a3d13f89f07ebb9382a6  $package" | sha256sum --check - &&
  mkdir -p "$stack_dir/grafana" &&
  dpkg-deb -x "$package" "$stack_dir/grafana"
```

## Start and open

```sh
./scripts/start-grafana.sh
```

Open the [Shorty dashboard](http://127.0.0.1:3000/d/shorty-observability) and sign in as `admin`. The generated initial password is in `~/.local/share/shorty-stack/grafana-state/admin-password`. A password changed in Grafana takes precedence on subsequent starts. Dashboard JSON updates in the checkout are picked up by the file provider. Use `pm2 logs shorty-grafana` to inspect startup or provisioning errors.

For an existing Grafana distribution, point `GRAFANA_HOME` to its directory containing `bin/grafana` and `conf/defaults.ini` when starting the process for the first time. The script provisions this laptop's Prometheus data source with a five-second scrape interval.
