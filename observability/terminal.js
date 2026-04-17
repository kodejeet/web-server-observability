const blessed = require('blessed')
const contrib = require('blessed-contrib')
const WebSocket = require('ws')

// ─── Screen Setup ───────────────────────────────────────
const screen = blessed.screen({
  smartCSR: true,
  title: 'Shorty Observability Dashboard',
  fullUnicode: true
})

// ─── Layout Grid ────────────────────────────────────────
const grid = new contrib.grid({ rows: 12, cols: 12, screen })

// Title bar (row 0, cols 0-11)
const titleBox = grid.set(0, 0, 1, 12, blessed.box, {
  content: ' {bold}SHORTY{/bold} Observability Dashboard  {gray-fg}• Terminal{/gray-fg}',
  tags: true,
  style: {
    fg: 'white',
    bg: 'blue',
    bold: true
  }
})

// Stats bar (row 1, cols 0-11)
const statsBox = grid.set(1, 0, 1, 12, blessed.box, {
  content: ' Requests: 0 | Errors: 0 | Avg RT: 0ms | Connections: 0',
  tags: true,
  style: {
    fg: 'white',
    bg: 235
  }
})

// Request log (row 2-8, cols 0-11)
const requestLog = grid.set(2, 0, 7, 9, contrib.log, {
  label: ' Live Request Feed ',
  tags: true,
  style: {
    label: { fg: 'cyan', bold: true },
    border: { fg: 'blue' },
    fg: 'white'
  },
  scrollbar: {
    style: { bg: 'blue' }
  },
  bufferLength: 200
})

// RPM Sparkline (row 2-4, cols 9-11)
const sparkline = grid.set(2, 9, 3, 3, contrib.sparkline, {
  label: ' Requests/min ',
  tags: true,
  style: {
    label: { fg: 'cyan', bold: true },
    border: { fg: 'blue' },
    fg: 'green'
  }
})

// Method breakdown (row 5-8, cols 9-11)
const methodBar = grid.set(5, 9, 4, 3, contrib.bar, {
  label: ' Methods ',
  barWidth: 6,
  barSpacing: 2,
  xOffset: 0,
  maxHeight: 100,
  style: {
    label: { fg: 'cyan', bold: true },
    border: { fg: 'blue' }
  }
})

// PM2 table (row 9-11, cols 0-5)
const pm2Table = grid.set(9, 0, 3, 6, contrib.table, {
  label: ' PM2 Processes ',
  columnSpacing: 2,
  columnWidth: [16, 10, 8, 12, 10, 10],
  tags: true,
  style: {
    label: { fg: 'cyan', bold: true },
    border: { fg: 'blue' },
    header: { fg: 'yellow', bold: true },
    cell: { fg: 'white' }
  }
})

pm2Table.setData({
  headers: ['Name', 'Status', 'CPU %', 'Memory', 'Restarts', 'Uptime'],
  data: [['Waiting...', '-', '-', '-', '-', '-']]
})

// Cloudflare box (row 9-11, cols 6-11)
const cfBox = grid.set(9, 6, 3, 6, blessed.box, {
  label: ' Cloudflare Tunnel ',
  tags: true,
  content: ' Waiting for Cloudflare data...',
  style: {
    label: { fg: 'cyan', bold: true },
    border: { fg: 'blue' },
    fg: 'white'
  }
})

// ─── Stats State ────────────────────────────────────────
let totalRequests = 0
let errorCount = 0
let totalResponseTime = 0
let rpmData = new Array(10).fill(0)
let methodCounts = { GET: 0, POST: 0, PUT: 0, DELETE: 0, PATCH: 0 }

function updateStatsBar() {
  const avgRt = totalRequests > 0 ? Math.round(totalResponseTime / totalRequests) : 0
  statsBox.setContent(
    ` {bold}Requests:{/bold} {green-fg}${totalRequests}{/green-fg}` +
    ` | {bold}Errors:{/bold} {red-fg}${errorCount}{/red-fg}` +
    ` | {bold}Avg RT:{/bold} {yellow-fg}${avgRt}ms{/yellow-fg}` +
    ` | {bold}Source:{/bold} ws://localhost:4000`
  )
}

function colorForMethod(method) {
  switch (method) {
    case 'GET': return '{green-fg}'
    case 'POST': return '{yellow-fg}'
    case 'PUT': return '{blue-fg}'
    case 'DELETE': return '{red-fg}'
    case 'PATCH': return '{magenta-fg}'
    default: return '{white-fg}'
  }
}

function colorForStatus(status) {
  if (status >= 500) return '{magenta-fg}'
  if (status >= 400) return '{red-fg}'
  if (status >= 300) return '{cyan-fg}'
  if (status >= 200) return '{green-fg}'
  return '{white-fg}'
}

function colorEndTag() {
  return '{/}'
}

function formatBytes(bytes) {
  if (!bytes || bytes === 0) return '0 B'
  const k = 1024
  const sizes = ['B', 'KB', 'MB', 'GB']
  const i = Math.floor(Math.log(bytes) / Math.log(k))
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i]
}

function formatUptime(ms) {
  if (!ms) return '-'
  const s = Math.floor((Date.now() - ms) / 1000)
  if (s < 60) return s + 's'
  if (s < 3600) return Math.floor(s / 60) + 'm'
  if (s < 86400) return Math.floor(s / 3600) + 'h ' + Math.floor((s % 3600) / 60) + 'm'
  return Math.floor(s / 86400) + 'd'
}

// ─── Handle Messages ────────────────────────────────────
function handleMessage(data) {
  switch (data.type) {
    case 'snapshot':
      if (data.stats) {
        totalRequests = data.stats.totalRequests || 0
        errorCount = data.stats.errorCount || 0
        rpmData = data.stats.requestsPerMinute || rpmData
        if (data.stats.methodCounts) methodCounts = { ...methodCounts, ...data.stats.methodCounts }
        updateStatsBar()
        updateCharts()
      }
      if (data.pm2) updatePm2(data.pm2)
      if (data.cloudflare) updateCf(data.cloudflare)
      break

    case 'request':
      handleRequest(data)
      break

    case 'stats':
      totalRequests = data.totalRequests || totalRequests
      errorCount = data.errorCount || errorCount
      if (data.requestsPerMinute) rpmData = data.requestsPerMinute
      if (data.methodCounts) methodCounts = { ...methodCounts, ...data.methodCounts }
      updateStatsBar()
      updateCharts()
      break

    case 'pm2':
      updatePm2(data.processes)
      break

    case 'cloudflare':
      updateCf(data.metrics)
      break
  }

  screen.render()
}

function handleRequest(event) {
  const time = new Date(event.timestamp).toLocaleTimeString('en-US', { hour12: false })
  const method = event.method || '???'
  const path = (event.path || '/').substring(0, 30)
  const status = event.status || 0
  const rt = event.responseTime != null ? event.responseTime + 'ms' : '-'
  const ip = event.ip || '-'
  const geo = event.geo ? `${event.geo.country}/${event.geo.city}` : ''

  const mc = colorForMethod(method)
  const sc = colorForStatus(status)
  const end = colorEndTag()

  const line = `{gray-fg}${time}{/} ${mc}${method.padEnd(7)}${end} ${path.padEnd(30)} ${sc}${String(status).padEnd(4)}${end} ${rt.padStart(8)}  ${ip.padStart(15)}  {gray-fg}${geo}{/}`

  requestLog.log(line)

  totalRequests++
  totalResponseTime += (event.responseTime || 0)
  if (status >= 400) errorCount++
  updateStatsBar()
}

function updateCharts() {
  // Sparkline
  sparkline.setData(['RPM'], [rpmData])

  // Method bar
  const methods = Object.keys(methodCounts).filter(m => methodCounts[m] > 0)
  if (methods.length > 0) {
    methodBar.setData({
      titles: methods,
      data: methods.map(m => methodCounts[m])
    })
  }
}

function updatePm2(processes) {
  if (!processes || !processes.length) return
  const data = processes.map(p => [
    p.name,
    p.status,
    String(p.cpu) + '%',
    formatBytes(p.memory),
    String(p.restarts),
    formatUptime(p.uptime)
  ])

  pm2Table.setData({
    headers: ['Name', 'Status', 'CPU %', 'Memory', 'Restarts', 'Uptime'],
    data
  })
}

function updateCf(metrics) {
  if (!metrics) return

  let totalReqs = 0
  let activeStreams = 0

  if (metrics['cloudflared_tunnel_total_requests']) {
    for (const m of metrics['cloudflared_tunnel_total_requests']) {
      totalReqs += m.value
    }
  }

  if (metrics['cloudflared_tunnel_active_streams']) {
    for (const m of metrics['cloudflared_tunnel_active_streams']) {
      activeStreams += m.value
    }
  }

  cfBox.setContent(
    `\n  {bold}Tunnel Requests:{/bold}  {green-fg}${totalReqs.toLocaleString()}{/green-fg}\n` +
    `  {bold}Active Streams:{/bold}   {cyan-fg}${activeStreams}{/cyan-fg}\n` +
    `  {bold}Status:{/bold}           {green-fg}● Connected{/green-fg}`
  )
}

// ─── WebSocket Connection ───────────────────────────────
let reconnectTimer

function connect() {
  requestLog.log('{gray-fg}Connecting to ws://localhost:4000...{/}')

  const ws = new WebSocket('ws://localhost:4000')

  ws.on('open', () => {
    requestLog.log('{green-fg}Connected to observability server{/}')
    screen.render()
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
  })

  ws.on('message', (raw) => {
    try {
      const data = JSON.parse(raw.toString())
      handleMessage(data)
    } catch (e) {
      // skip unparseable messages
    }
  })

  ws.on('close', () => {
    requestLog.log('{red-fg}Disconnected. Reconnecting in 3s...{/}')
    screen.render()
    reconnectTimer = setTimeout(connect, 3000)
  })

  ws.on('error', (err) => {
    requestLog.log(`{red-fg}Connection error: ${err.message}{/}`)
    screen.render()
  })
}

// ─── Keyboard Shortcuts ─────────────────────────────────
screen.key(['escape', 'q', 'C-c'], () => {
  return process.exit(0)
})

// ─── Start ──────────────────────────────────────────────
updateStatsBar()
updateCharts()
connect()
screen.render()
