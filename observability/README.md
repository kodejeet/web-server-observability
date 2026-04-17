# Observability Project Documentation

This README covers the entire scope of the `web-server-observability` implementation for the Shorty project. It explains how to run, configure, and maintain the custom built analytics backend and premium Vercel/Grafana-inspired dashboard.

## Overview
We built a professional, 3-tier Observability System extending a simple Express.js URL Shortener (`shorty`).

The observability architecture is split into:
1. **Data Ingestion (Server)** - Listens to inputs via NGINX access log files, PM2 process polling, Cloudflare Quic Tunnel scraping, and Express.js fire-and-forget middleware streams.
2. **Data Aggregation (Backend)** - A real-time Node.js backend computing latencies, percentiles, RPS, bandwidth, memory footprint, and geographic location of traffic via `geoip-lite`.
3. **Dashboards (Frontend)** - A dual-layer presentation engine including a CLI terminal dashboard (`blessed-contrib`) and a highly-polished HTML dashboard (`Chart.js`) operating on `IBM Plex Mono` metrics over an `Inter` base.

---

## 1. Setup & Installation

All observability code runs inside the `/observability` directory. The main URL Shortener codebase is located at `/projects/web-server-url-shortener`.

### Requirements
Ensure you have PM2, Node.js v16+, and the `cloudflared` tunnel CLI correctly installed on your machine.
Install observability dependencies:
```bash
cd observability
npm install express geoip-lite pm2 ip-cidr blessed-contrib ws
```

## 2. Running The Engine

The observability stack should be run in a daemon mode since it continuously tracks the CPU footprint and metrics background. We will use `pm2`.

**Step 1:** Run your regular Shorty App with PM2.
```bash
cd /projects/web-server-url-shortener
pm2 start app.js --name shorty
```

**Step 2:** Start the Observability Daemon Server.
```bash
cd /projects/web-server-observability/observability
pm2 start server.js --name observability
```
This spawns:
- WebSocket Analytics Server on `:4000`
- Prometheus Metrics Feed on `:9091/metrics`
- The Premium Dashboard UI natively served on `http://localhost:4000`

---

## 3. The Analytics Engine

### Express Middleware Hook
To trace live requests without impacting latency, your Express app uses a custom non-blocking hook. Found in your main app `app.js` file:
```javascript
app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    fetch('http://localhost:4000/ingest', {
      method: 'POST',
      body: JSON.stringify({
        method: req.method,
        path: req.path,
        status: res.statusCode,
        responseTime: Date.now() - start,
        ip: req.headers['cf-connecting-ip'] || req.ip
      })
    }).catch(() => {});
  });
  next();
});
```
This `ingest` stream is the cornerstone for live feed plotting, Top IP counting, and overall p95/p99 latency calculations.

### NGINX Logs
If `shorty` goes down, NGINX is usually logging `502 Bad Gateway` raw proxy hits. Our node backend handles tailing NGINX logs internally if NGINX natively hosts the connection (`/var/log/nginx/access.log`).

### Cloudflare Quic Metrics
The `cloudflared` tunnel broadcasts hidden Prometheus metrics natively at `:20421/metrics`. The `server.js` scrapes this endpoint every 5 seconds to calculate exact `Rtt` stream latency.

---

## 4. The Presentation Layer (Dashboard)

Located at `http://localhost:4000/`

Powered directly by `index.html`, which pulls realtime metrics directly injected via WebSockets (`wss://`) providing sub-100 millisecond visual latency updates.

The Dashboard was intentionally styled avoiding generic AI trends, using specific flat grey scales `var(--bg-1:#181a1f)`, exact pixel borders `var(--border:#2a2e36)`, circular SVG drawing paths for percentage displays, Tabular Numerical spacing, and specific metric classes. 
All CSS lives inside `index.html` natively to avoid cache breakage on update deployments. 

If WebSocket connections ever drop (`wsOk=false`), the script seamlessly automatically downgrades connection protocol to API polling (`GET /api/stats` and `GET /api/recent`) every 2 seconds, guaranteeing 0 display failure rates.
