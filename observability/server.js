const express = require('express')
const http = require('http')
const { WebSocketServer } = require('ws')
const path = require('path')
const { spawn, exec } = require('child_process')
const os = require('os')
const geoip = require('geoip-lite')
const promClient = require('prom-client')

const app = express()
const server = http.createServer(app)
const PORT = 4000

app.use(express.json())
app.use(express.static(path.join(__dirname, 'public')))

// ─── WebSocket ──────────────────────────────────────────────────
const wss = new WebSocketServer({ server })
const clients = new Set()

wss.on('connection', (ws) => {
  clients.add(ws)
  ws.on('close', () => clients.delete(ws))
  ws.on('error', () => clients.delete(ws))
  ws.send(JSON.stringify({
    type: 'snapshot',
    stats: getFullStats(),
    pm2: lastPm2Data,
    cloudflare: lastCloudflareData,
    system: lastSystemData
  }))
})

function broadcast(data) {
  const msg = JSON.stringify(data)
  for (const ws of clients) {
    if (ws.readyState === 1) ws.send(msg)
  }
}

// ─── Stats ──────────────────────────────────────────────────────
const startTime = Date.now()

let stats = {
  totalRequests: 0,
  errorCount: 0,
  totalResponseTime: 0,
  responseTimes: [],
  methodCounts: { GET: 0, POST: 0, PUT: 0, DELETE: 0, PATCH: 0, OPTIONS: 0, HEAD: 0 },
  statusCounts: {},
  pathCounts: {},
  ipCounts: {},
  countryCounts: {},
  recentRequests: [],
  totalBytes: 0,
  requestsPerMinute: [],
  requestsPerSecond: new Array(60).fill(0),
  statusSeries: { '2xx': new Array(10).fill(0), '3xx': new Array(10).fill(0), '4xx': new Array(10).fill(0), '5xx': new Array(10).fill(0) }
}

let lastPm2Data = null
let lastCloudflareData = null
let lastSystemData = null

// Percentile calculation
function percentile(arr, p) {
  if (!arr.length) return 0
  const sorted = [...arr].sort((a, b) => a - b)
  const idx = Math.ceil(p / 100 * sorted.length) - 1
  return sorted[Math.max(0, idx)]
}

function getFullStats() {
  const uptime = Date.now() - startTime
  const topRoutes = Object.entries(stats.pathCounts)
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 10)
    .map(([path, data]) => ({
      path,
      count: data.count,
      avgTime: data.totalTime > 0 ? Math.round(data.totalTime / data.count) : 0,
      errors: data.errors
    }))

  const topIPs = Object.entries(stats.ipCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([ip, count]) => ({ ip, count }))

  const topCountries = Object.entries(stats.countryCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([country, count]) => ({ country, count }))

  return {
    totalRequests: stats.totalRequests,
    errorCount: stats.errorCount,
    avgResponseTime: stats.totalRequests > 0
      ? Math.round(stats.totalResponseTime / stats.totalRequests) : 0,
    errorRate: stats.totalRequests > 0
      ? ((stats.errorCount / stats.totalRequests) * 100).toFixed(1) : '0.0',
    p50: percentile(stats.responseTimes, 50),
    p95: percentile(stats.responseTimes, 95),
    p99: percentile(stats.responseTimes, 99),
    activeConnections: clients.size,
    methodCounts: stats.methodCounts,
    statusCounts: stats.statusCounts,
    requestsPerMinute: stats.requestsPerMinute,
    requestsPerSecond: stats.requestsPerSecond,
    statusSeries: stats.statusSeries,
    topRoutes,
    topIPs,
    topCountries,
    totalBytes: stats.totalBytes,
    uptime
  }
}

// RPM buckets
const minuteBuckets = new Array(10).fill(0)
let currentMinute = Math.floor(Date.now() / 60000)

function tickMinuteBucket() {
  const now = Math.floor(Date.now() / 60000)
  while (currentMinute < now) {
    minuteBuckets.push(0)
    minuteBuckets.shift()
    // shift status series too
    for (const k of Object.keys(stats.statusSeries)) {
      stats.statusSeries[k].push(0)
      stats.statusSeries[k].shift()
    }
    currentMinute++
  }
}

// RPS buckets
let currentSecond = Math.floor(Date.now() / 1000)
function tickSecondBucket() {
  const now = Math.floor(Date.now() / 1000)
  while (currentSecond < now) {
    stats.requestsPerSecond.push(0)
    stats.requestsPerSecond.shift()
    currentSecond++
  }
}

setInterval(tickMinuteBucket, 5000)
setInterval(tickSecondBucket, 1000)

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
const activeConnectionsGauge = new promClient.Gauge({
  name: 'active_connections', help: 'Active WebSocket connections',
  registers: [register], collect() { this.set(clients.size) }
})
const shortLinksCreated = new promClient.Counter({
  name: 'short_links_created_total', help: 'Total short links created', registers: [register]
})
const shortLinkRedirects = new promClient.Counter({
  name: 'short_link_redirects_total', help: 'Total short link redirects',
  labelNames: ['slug'], registers: [register]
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
metricsApp.listen(9091, () => console.log('Metrics: :9091/metrics'))

// ─── Ingest ─────────────────────────────────────────────────────
app.post('/ingest', (req, res) => {
  processEvent(req.body)
  res.sendStatus(204)
})

function processEvent(event) {
  const { method, path: reqPath, status, responseTime, ip, source, bytes } = event

  let geo = null
  if (ip) {
    const lookup = geoip.lookup(ip)
    if (lookup) {
      geo = { country: lookup.country, city: lookup.city || 'Unknown', ll: lookup.ll }
      stats.countryCounts[lookup.country] = (stats.countryCounts[lookup.country] || 0) + 1
    }
  }

  stats.totalRequests++
  if (status >= 400) stats.errorCount++
  if (responseTime != null) {
    stats.totalResponseTime += responseTime
    stats.responseTimes.push(responseTime)
    if (stats.responseTimes.length > 5000) stats.responseTimes = stats.responseTimes.slice(-2500)
  }
  if (method && stats.methodCounts.hasOwnProperty(method)) stats.methodCounts[method]++
  stats.statusCounts[status] = (stats.statusCounts[status] || 0) + 1
  stats.totalBytes += (bytes || 0)

  if (ip) stats.ipCounts[ip] = (stats.ipCounts[ip] || 0) + 1

  // Path tracking
  if (reqPath) {
    if (!stats.pathCounts[reqPath]) stats.pathCounts[reqPath] = { count: 0, totalTime: 0, errors: 0 }
    stats.pathCounts[reqPath].count++
    stats.pathCounts[reqPath].totalTime += (responseTime || 0)
    if (status >= 400) stats.pathCounts[reqPath].errors++
  }

  // Time buckets
  tickMinuteBucket()
  minuteBuckets[minuteBuckets.length - 1]++
  tickSecondBucket()
  stats.requestsPerSecond[stats.requestsPerSecond.length - 1]++

  // Status series
  if (status >= 200 && status < 300) stats.statusSeries['2xx'][stats.statusSeries['2xx'].length - 1]++
  else if (status >= 300 && status < 400) stats.statusSeries['3xx'][stats.statusSeries['3xx'].length - 1]++
  else if (status >= 400 && status < 500) stats.statusSeries['4xx'][stats.statusSeries['4xx'].length - 1]++
  else if (status >= 500) stats.statusSeries['5xx'][stats.statusSeries['5xx'].length - 1]++

  // Prometheus
  if (method && reqPath) {
    httpRequestsTotal.inc({ method, route: reqPath, status_code: String(status) })
    httpRequestDuration.observe({ method, route: reqPath }, (responseTime || 0) / 1000)
    if (method === 'POST' && reqPath === '/url') shortLinksCreated.inc()
    if (method === 'GET' && reqPath.match(/^\/[a-zA-Z0-9_-]+$/) && reqPath !== '/' &&
      !reqPath.startsWith('/login') && !reqPath.startsWith('/signup') &&
      !reqPath.startsWith('/url') && !reqPath.startsWith('/user') &&
      !reqPath.startsWith('/assets') && !reqPath.startsWith('/logout') &&
      status >= 300 && status < 400) {
      shortLinkRedirects.inc({ slug: reqPath.slice(1) })
    }
  }

  const enrichedEvent = {
    type: 'request',
    timestamp: new Date().toISOString(),
    source: source || 'express',
    method, path: reqPath, status, responseTime, ip, geo
  }

  stats.recentRequests.unshift(enrichedEvent)
  if (stats.recentRequests.length > 200) stats.recentRequests.length = 200

  stats.requestsPerMinute = [...minuteBuckets]

  broadcast(enrichedEvent)
  broadcast({ type: 'stats', ...getFullStats() })
}

// ─── Nginx Log Watcher ──────────────────────────────────────────
function startNginxWatcher() {
  const logPath = '/var/log/nginx/access.log'
  try {
    const tail = spawn('tail', ['-f', '-n', '0', logPath])
    tail.stdout.on('data', (data) => {
      const lines = data.toString().split('\n').filter(Boolean)
      for (const line of lines) {
        const parsed = parseNginxLine(line)
        if (parsed) {
          processEvent({
            source: 'nginx', method: parsed.method, path: parsed.path,
            status: parsed.status, responseTime: null, ip: parsed.ip, bytes: parsed.bytes
          })
        }
      }
    })
    tail.stderr.on('data', (d) => console.error('Nginx watcher error:', d.toString()))
    tail.on('error', (err) => console.warn('Nginx watcher unavailable:', err.message))
    console.log('Nginx log watcher started')
  } catch (err) { console.warn('Nginx watcher failed:', err.message) }
}

function parseNginxLine(line) {
  const match = line.match(
    /^(\S+)\s+\S+\s+\S+\s+\[.*?\]\s+"(\S+)\s+(\S+)\s+\S+"\s+(\d+)\s+(\d+)/
  )
  if (!match) return null
  return {
    ip: match[1] === '-' ? null : match[1],
    method: match[2], path: match[3],
    status: parseInt(match[4], 10),
    bytes: parseInt(match[5], 10) || 0
  }
}

// ─── PM2 ────────────────────────────────────────────────────────
function startPm2Polling() {
  setInterval(() => {
    exec('pm2 jlist', (err, stdout) => {
      if (err || !stdout) return
      try {
        const processes = JSON.parse(stdout)
        const pm2Data = processes.map(p => ({
          name: p.name,
          status: p.pm2_env?.status || 'unknown',
          cpu: p.monit?.cpu || 0,
          memory: p.monit?.memory || 0,
          restarts: p.pm2_env?.restart_time || 0,
          uptime: p.pm2_env?.pm_uptime || 0
        }))
        for (const p of pm2Data) {
          pm2CpuGauge.set({ name: p.name }, p.cpu)
          pm2MemoryGauge.set({ name: p.name }, p.memory)
          pm2RestartsCounter.set({ name: p.name }, p.restarts)
        }
        lastPm2Data = pm2Data
        broadcast({ type: 'pm2', processes: pm2Data })
      } catch (e) { }
    })
  }, 5000)
  console.log('PM2 polling started (5s)')
}

// ─── Cloudflare ─────────────────────────────────────────────────
function startCloudflareScraper() {
  setInterval(async () => {
    try {
      const res = await fetch('http://127.0.0.1:20241/metrics')
      const text = await res.text()
      lastCloudflareData = parsePrometheusText(text)
      broadcast({ type: 'cloudflare', metrics: lastCloudflareData })
    } catch (err) { }
  }, 5000)
  console.log('Cloudflare scraper started (5s)')
}

function parsePrometheusText(text) {
  const metrics = {}
  for (const line of text.split('\n')) {
    if (line.startsWith('#') || !line.trim()) continue
    const match = line.match(/^([a-zA-Z_:][a-zA-Z0-9_:]*?)(?:\{(.*?)\})?\s+(.+?)(?:\s+\d+)?$/)
    if (match) {
      const [, name, labels, value] = match
      if (!metrics[name]) metrics[name] = []
      metrics[name].push({ labels: labels ? parseLabels(labels) : {}, value: parseFloat(value) })
    }
  }
  return metrics
}

function parseLabels(str) {
  const labels = {}
  let m
  const re = /(\w+)="([^"]*?)"/g
  while ((m = re.exec(str))) labels[m[1]] = m[2]
  return labels
}

// ─── API ────────────────────────────────────────────────────────
app.get('/api/stats', (req, res) => {
  res.json({
    stats: getFullStats(),
    pm2: lastPm2Data,
    cloudflare: lastCloudflareData,
    system: lastSystemData
  })
})

app.get('/api/recent', (req, res) => {
  const since = parseInt(req.query.since) || 0
  const recent = since
    ? stats.recentRequests.filter(r => new Date(r.timestamp).getTime() > since)
    : stats.recentRequests.slice(0, 50)
  res.json({ requests: recent })
})

// ─── Start ──────────────────────────────────────────────────────
server.listen(PORT, () => {
  console.log(`Observability server: :${PORT}`)
  console.log(`Dashboard: http://localhost:${PORT}`)
  startNginxWatcher()
  startPm2Polling()
  startCloudflareScraper()
})
