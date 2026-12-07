const express = require('express')
const http = require('node:http')
const path = require('node:path')
const os = require('node:os')
const { access, constants } = require('node:fs')
const { isIP } = require('node:net')
const { createInterface } = require('node:readline')
const { spawn, execFile } = require('node:child_process')
const { promisify } = require('node:util')
const { WebSocketServer } = require('ws')
const promClient = require('prom-client')
const { Traffic, normalize } = require('./traffic')

const execFileAsync = promisify(execFile)
const app = express()
const server = http.createServer(app)
const traffic = new Traffic()
const sources = Object.fromEntries(['nginx', 'pm2', 'cloudflare'].map(name =>
  [name, { status: 'waiting', updatedAt: null }]))
let lastPm2Data = null
let lastCloudflareData = null
let lastSystemData = null

function sourceStatus(name, status) {
  sources[name] = { status, updatedAt: new Date().toISOString() }
}
function snapshot() {
  return {
    stats: traffic.stats(wss.clients.size), recentRequests: traffic.recentRequests.slice(0, 50),
    pm2: lastPm2Data, cloudflare: lastCloudflareData, system: lastSystemData,
    proxy: traffic.proxy, sources
  }
}
function localRequest(req) {
  // Reject cross-origin browser reads of this local operator dashboard.
  const host = req.headers.host || ''
  return /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host) &&
    (!req.headers.origin || req.headers.origin === 'http://' + host)
}
app.use((req, res, next) => localRequest(req) ? next() : res.sendStatus(403))
app.use(express.json({ limit: '32kb' }))
app.use(express.static(path.join(__dirname, 'public')))
const wss = new WebSocketServer({ server, verifyClient: ({ req }) => localRequest(req) })
wss.on('connection', ws => {
  ws.on('error', () => ws.terminate())
  ws.send(JSON.stringify({ type: 'snapshot', ...snapshot() }))
})
function broadcast(data) {
  if (!wss.clients.size) return
  const message = JSON.stringify(data)
  for (const ws of wss.clients) {
    if (ws.bufferedAmount > 1024 * 1024) ws.terminate()
    else if (ws.readyState === ws.OPEN) ws.send(message)
  }
}

// ─── System Metrics ─────────────────────────────────────────────
let prevCpuInfo = os.cpus()

function getSystemMetrics() {
  const cpus = os.cpus()
  let totalIdle = 0, totalTick = 0
  for (let i = 0; i < cpus.length; i++) {
    const prev = prevCpuInfo[i] || cpus[i]
    const curr = cpus[i]
    const idleDelta = curr.times.idle - prev.times.idle
    const totalDelta = Object.values(curr.times).reduce((a, b) => a + b, 0) -
      Object.values(prev.times).reduce((a, b) => a + b, 0)
    totalIdle += idleDelta
    totalTick += totalDelta
  }
  prevCpuInfo = cpus

  const cpuPercent = totalTick > 0 ? ((1 - totalIdle / totalTick) * 100).toFixed(1) : '0.0'
  const totalMem = os.totalmem()
  const freeMem = os.freemem()
  const usedMem = totalMem - freeMem
  const loadAvg = os.loadavg()

  return {
    cpu: parseFloat(cpuPercent),
    memTotal: totalMem,
    memUsed: usedMem,
    memPercent: ((usedMem / totalMem) * 100).toFixed(1),
    loadAvg: loadAvg.map(l => l.toFixed(2)),
    uptime: os.uptime(),
    platform: os.platform(),
    hostname: os.hostname(),
    cores: cpus.length
  }
}

// Poll system metrics every 3 seconds
setInterval(() => {
  lastSystemData = getSystemMetrics()
  broadcast({ type: 'system', metrics: lastSystemData })
}, 3000)

// Initial
lastSystemData = getSystemMetrics()

// ─── Prometheus ─────────────────────────────────────────────────
const register = new promClient.Registry()
promClient.collectDefaultMetrics({ register })

const httpRequestsTotal = new promClient.Counter({
  name: 'http_requests_total', help: 'Total HTTP requests',
  labelNames: ['method', 'route', 'status_code'], registers: [register]
})
const httpRequestDuration = new promClient.Histogram({
  name: 'http_request_duration_seconds', help: 'HTTP request duration',
  labelNames: ['method', 'route'],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [register]
})
new promClient.Gauge({
  name: 'active_connections', help: 'Active WebSocket connections',
  registers: [register], collect() { this.set(wss.clients.size) }
})
const shortLinksCreated = new promClient.Counter({
  name: 'short_links_created_total', help: 'Total short links created', registers: [register]
})
const shortLinkRedirects = new promClient.Counter({
  name: 'short_link_redirects_total', help: 'Total short link redirects',
  registers: [register]
})
const pm2CpuGauge = new promClient.Gauge({
  name: 'pm2_process_cpu_percent', help: 'PM2 CPU%',
  labelNames: ['name'], registers: [register]
})
const pm2MemoryGauge = new promClient.Gauge({
  name: 'pm2_process_memory_bytes', help: 'PM2 memory',
  labelNames: ['name'], registers: [register]
})
const pm2RestartsCounter = new promClient.Gauge({
  name: 'pm2_process_restarts_total', help: 'PM2 restarts',
  labelNames: ['name'], registers: [register]
})

const metricsApp = express()
metricsApp.get('/metrics', async (req, res) => {
  res.set('Content-Type', register.contentType)
  res.end(await register.metrics())
})
const metricsServer = metricsApp.listen(Number(process.env.METRICS_PORT || 9091), '127.0.0.1', () => {
  console.log('Metrics listening on 127.0.0.1:' + metricsServer.address().port)
})


const proxyRequests = new promClient.Counter({
  name: 'shorty_nginx_requests_total', help: 'Requests observed in the configured access log',
  labelNames: ['status_code'], registers: [register]
})
const proxyBytes = new promClient.Counter({
  name: 'shorty_nginx_response_bytes_total', help: 'Body bytes in the configured access log',
  registers: [register]
})

app.post('/ingest', (req, res) => {
  const event = normalize(req.body)
  if (!event) return res.status(400).json({ error: 'Invalid Express request observation' })
  const row = traffic.record(event)
  if (row) {
    const { method, route, status, responseTime, outcome } = row
    httpRequestsTotal.inc({ method, route, status_code: String(status) })
    if (responseTime !== null) httpRequestDuration.observe({ method, route }, responseTime / 1000)
    if (outcome === 'link_created') shortLinksCreated.inc()
    if (outcome === 'link_redirected') shortLinkRedirects.inc()
    broadcast(row)
  }
  res.sendStatus(204)
})

function watchNginx() {
  const file = process.env.NGINX_ACCESS_LOG || '/var/log/nginx/access.log'
  const tail = spawn('tail', ['-F', '-n', '0', '--', file], { stdio: ['ignore', 'pipe', 'pipe'] })
  let closed = false
  const check = () => access(file, constants.R_OK, err => sourceStatus('nginx', err || closed ? 'unavailable' : 'ok'))
  check()
  const timer = setInterval(check, 5000)
  createInterface({ input: tail.stdout }).on('line', line => {
    const match = /^(\S+)\s+\S+\s+\S+\s+\[[^\]]+\]\s+"(\S+)\s+(\S+)\s+[^"]+"\s+(\d{3})\s+(\d+)/.exec(line)
    if (!match) return
    const [, addr, method, target, status, bytes] = match
    const event = normalize({ method, path: target, status: Number(status), bytes: Number(bytes), ip: isIP(addr) ? addr : null })
    if (!event) return
    event.source = 'nginx'
    proxyRequests.inc({ status_code: status })
    proxyBytes.inc(event.bytes)
    broadcast(traffic.record(event))
  })
  tail.stderr.on('data', () => check())
  const stopped = () => {
    closed = true
    clearInterval(timer)
    sourceStatus('nginx', 'unavailable')
  }
  tail.on('error', stopped)
  tail.on('close', stopped)
  // tail -F keeps its file descriptor open across rotation. Terminate it with the collector.
  process.on('exit', () => tail.kill())
}

async function pollPm2() {
  let rows = null
  try {
    const { stdout } = await execFileAsync('pm2', ['jlist'], { timeout: 4000, maxBuffer: 8 * 1024 * 1024 })
    rows = JSON.parse(stdout).map(p => ({
      name: p.name, status: p.pm2_env?.status || 'unknown', cpu: p.monit.cpu,
      memory: p.monit.memory, restarts: p.pm2_env.restart_time, uptime: p.pm2_env.pm_uptime
    }))
  } catch {
    // PM2 may be offline, or its socket may belong to a different user.
  }
  lastPm2Data = rows
  sourceStatus('pm2', rows ? 'ok' : 'unavailable')
  pm2CpuGauge.reset()
  pm2MemoryGauge.reset()
  pm2RestartsCounter.reset()
  for (const p of rows || []) {
    if (Number.isFinite(p.cpu)) pm2CpuGauge.set({ name: p.name }, p.cpu)
    if (Number.isFinite(p.memory)) pm2MemoryGauge.set({ name: p.name }, p.memory)
    if (Number.isFinite(p.restarts)) pm2RestartsCounter.set({ name: p.name }, p.restarts)
  }
  broadcast({ type: 'pm2', processes: rows, sources })
}

function parseTunnelMetrics(text) {
  const metrics = Object.create(null)
  for (const line of text.split('\n')) {
    const match = /^((?:cloudflared_tunnel_|quic_client_)[\w:]+)(?:\{(.*)\})?\s+(\S+)(?:\s+\d+)?$/.exec(line)
    if (!match) continue
    const [, name, rawLabels = '', rawValue] = match
    const value = Number(rawValue)
    if (!Number.isFinite(value)) continue
    const labels = Object.create(null)
    for (const [, key, label] of rawLabels.matchAll(/(\w+)="((?:\\.|[^"\\])*)"/g)) {
      labels[key] = label.replace(/\\(["\\n])/g, (_, c) => c === 'n' ? '\n' : c)
    }
    ;(metrics[name] ||= []).push({ labels, value })
  }
  return metrics
}
async function pollTunnel() {
  try {
    const url = process.env.CLOUDFLARED_METRICS_URL || 'http://127.0.0.1:20241/metrics'
    const response = await fetch(url, { signal: AbortSignal.timeout(4000) })
    if (!response.ok) throw new Error('Tunnel metrics HTTP failure')
    const metrics = parseTunnelMetrics(await response.text())
    if (!Object.keys(metrics).length) throw new Error('Missing tunnel metrics')
    lastCloudflareData = metrics
  } catch {
    lastCloudflareData = null
  }
  sourceStatus('cloudflare', lastCloudflareData ? 'ok' : 'unavailable')
  broadcast({ type: 'cloudflare', metrics: lastCloudflareData, sources })
}

app.get('/api/stats', (req, res) => res.json(snapshot()))
app.get('/api/recent', (req, res) => {
  const since = Number(req.query.since) || 0
  const requests = since
    ? traffic.recentRequests.filter(row => Date.parse(row.timestamp) > since)
    : traffic.recentRequests.slice(0, 50)
  res.json({ requests })
})

server.listen(Number(process.env.OBS_PORT || 4000), '127.0.0.1', () => {
  console.log('Observability server running on 127.0.0.1:' + server.address().port)
  watchNginx()
  pollPm2()
  pollTunnel()
  setInterval(pollPm2, 5000)
  setInterval(pollTunnel, 5000)
  setInterval(() => {
    if (wss.clients.size) broadcast({ type: 'stats', ...traffic.stats(wss.clients.size), proxy: traffic.proxy, sources })
  }, 750)
})
process.once('SIGTERM', () => process.exit(0))
process.once('SIGINT', () => process.exit(0))
