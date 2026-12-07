const blessed = require('blessed')
const WebSocket = require('ws')
const { bytes, uptime, value, time, tunnel } = require('./public/format')

// Some tmux terminfo entries make blessed emit ACS letters for Unicode borders.
if (process.env.TMUX && /utf-?8/i.test(process.env.LC_ALL || process.env.LC_CTYPE || process.env.LANG || '')) {
  process.env.NCURSES_NO_UTF8_ACS ??= '1'
}
const screen = blessed.screen({ title: 'Shorty · Observability', smartCSR: true, fullUnicode: true })
const endpoint = process.env.SHORTY_OBS_WS || 'ws://127.0.0.1:4000'
const header = blessed.box({ parent: screen, top: 0, height: 1, width: '100%', tags: true, style: { bg: '#24443e', fg: 'white' } })
const metrics = blessed.box({ parent: screen, top: 2, height: 3, width: '100%', tags: true })
const panel = blessed.box({
  parent: screen, top: 5, bottom: 1, width: '100%', border: 'line', padding: { left: 1, right: 1 },
  tags: true, wrap: false, scrollable: true, alwaysScroll: true,
  style: { border: { fg: 'cyan' }, label: { fg: 'cyan', bold: true } }
})
const footer = blessed.box({ parent: screen, bottom: 0, height: 1, width: '100%', style: { fg: 'white', bg: '#293541' } })

let stats = {}, proxy = {}, sources = {}, system, pm2, cloudflare
let requests = [], frozen = null
let tab = 'requests'
let connection = 'Connecting'
let scheduled = false

// Strip terminal control characters and escape blessed markup in external strings.
function safe(text) {
  return blessed.escape(String(text ?? '—').replace(/[\x00-\x1f\x7f-\x9f]/g, ''))
}

function field(text, width) {
  const cleaned = String(text ?? '—').replace(/[\x00-\x1f\x7f-\x9f]/g, '')
  const chars = Array.from(cleaned)
  const clipped = chars.length > width ? chars.slice(0, width - 1).join('') + '…' : cleaned
  return safe(clipped.padEnd(width))
}

function tint(text, color) {
  return '{' + color + '-fg}' + text + '{/' + color + '-fg}'
}

function requestLines(width) {
  const data = frozen ?? requests
  const wide = width >= 100
  const showIp = width >= 70
  const pathWidth = Math.max(8, Math.min(wide ? 36 : 26, width - (wide ? 78 : showIp ? 53 : 38)))
  const fields = [field('TIME', 8), field('VERB', 6), field('PATH', pathWidth), field('CODE', 4), field('LATENCY', 10)]
  if (showIp) fields.push(field('CLIENT', wide ? 22 : 15))
  fields.push('SOURCE')
  if (wide) fields.push(' LOCATION')
  const lines = [tint(fields.join('  '), 'cyan'), '']
  for (const e of data) {
    const statusColor = e.status >= 500 ? 'magenta' : e.status >= 400 ? 'red' : e.status >= 300 ? 'cyan' : 'green'
    const methodColor = { GET:'green', POST:'yellow', PUT:'blue', DELETE:'red', PATCH:'magenta' }
    const cells = [time(e.timestamp), tint(field(e.method, 6), methodColor[e.method] || 'white'),
      field(e.path, pathWidth), tint(field(e.status, 4), statusColor), field(value(e.responseTime, ' ms'), 10)]
    if (showIp) cells.push(field(e.ip, wide ? 22 : 15))
    cells.push(field(e.source, 7))
    if (wide) cells.push(safe(e.geo ? [e.geo.country, e.geo.city].filter(Boolean).join('/') : '—'))
    lines.push(cells.join('  '))
  }
  if (!data.length) lines.push('Waiting for requests')
  return lines
}

function infraLines(width) {
  const labels = 'PROCESS               STATUS      CPU      MEMORY      RESTARTS  UPTIME'
  const lines = [tint('PM2  ·  ' + safe(sources.pm2?.status ?? 'waiting'), 'cyan'), labels]
  for (const p of pm2 ?? []) {
    const age = p.status === 'online' && p.uptime ? uptime((Date.now() - p.uptime) / 1000) : '—'
    lines.push([field(p.name, 20), field(p.status, 10), field(value(p.cpu, '%'), 7), field(bytes(p.memory), 10),
      field(p.restarts, 7), age].join('  '))
  }
  if (!pm2?.length) lines.push(pm2 ? 'No managed processes' : 'PM2 data unavailable')
  const cf = tunnel(cloudflare)
  lines.push('', tint('CLOUDFLARE TUNNEL  ·  ' + safe(sources.cloudflare?.status ?? 'waiting'), 'cyan'),
    safe(cf.status) + '   HA connections ' + value(cf.connections) + '   Requests ' + value(cf.requests),
    'Streams ' + value(cf.streams) + '   Mean QUIC RTT ' + value(cf.rtt, ' ms') + '   Edge ' + safe(cf.edges),
    '', tint('NGINX ACCESS LOG  ·  ' + safe(sources.nginx?.status ?? 'waiting'), 'cyan'),
    'Requests ' + value(proxy.totalRequests) + '   Errors ' + value(proxy.errorCount) + '   Body ' + bytes(proxy.totalBytes),
    '', tint('SYSTEM', 'cyan'), 'CPU ' + value(system?.cpu, '%') + '   Memory ' + value(system?.memPercent, '%') + '   Uptime ' + uptime(system?.uptime))
  return lines
}

function render() {
  const width = screen.width - 4
  header.setContent(' {bold}SHORTY{/bold}  /  Observability   ' + tint(safe(connection), connection === 'Live' ? 'green' : 'yellow'))
  const items = ['Requests ' + value(stats.totalRequests), 'Errors ' + value(stats.errorCount),
    'Mean ' + value(stats.avgResponseTime, ' ms'), 'P95 ' + value(stats.p95, ' ms')]
  metrics.setContent(' {bold}' + items.join('   ') + '{/bold}\n ' + trafficLine(width))
  panel.setLabel(tab === 'requests' ? ' Request stream' + (frozen ? ' · paused ' : ' ') : ' Infrastructure ')
  panel.setContent((tab === 'requests' ? requestLines(width) : infraLines(width)).join('\n'))
  footer.setContent(width < 78 ? ' 1 Feed   2 Infra   p Pause   ↑↓ Scroll   q Quit' :
    ' 1 Request stream   2 Infrastructure   p Pause/resume feed   ↑↓ Scroll   q Quit')
  screen.render()
}

function trafficLine(width) {
  const buckets = stats.requestsPerMinute ?? []
  const peak = Math.max(1, ...buckets)
  const graph = buckets.map(n => ' ▁▂▃▄▅▆▇█'[Math.ceil(n / peak * 8)]).join('')
  const methods = Object.entries(stats.methodCounts ?? {}).filter(([, n]) => n > 0)
  const labels = methods.map(([m, n]) => safe(m) + ' ' + value(n)).join('  ')
  const traffic = 'req/min [' + tint(graph, 'green') + ']  now ' + value(buckets.at(-1))
  return width < 70 ? traffic : traffic + '    ' + labels
}

function refresh() {
  if (scheduled) return
  scheduled = true
  setImmediate(() => { scheduled = false; render() })
}

function handle(msg) {
  switch (msg.type) {
    case 'snapshot':
      connection = 'Live'
      stats = msg.stats
      proxy = msg.proxy
      sources = msg.sources
      system = msg.system
      pm2 = msg.pm2
      cloudflare = msg.cloudflare
      requests = msg.recentRequests.slice(0, 100)
      break
    case 'request':
      requests.unshift(msg)
      requests.length = Math.min(requests.length, 100)
      break
    case 'stats':
      stats = msg
      if (msg.proxy) proxy = msg.proxy
      if (msg.sources) sources = msg.sources
      break
    case 'pm2': pm2 = msg.processes; break
    case 'cloudflare': cloudflare = msg.metrics; break
    case 'system': system = msg.metrics; break
    default: return
  }
  refresh()
}

function connect() {
  const socket = new WebSocket(endpoint)
  socket.on('message', raw => handle(JSON.parse(raw)))
  socket.on('error', () => socket.close())
  socket.on('close', () => {
    connection = 'Offline · retrying'
    refresh()
    setTimeout(connect, 3000)
  })
}

function changeTab(name) {
  tab = name
  panel.setScroll(0)
  render()
}

screen.key(['1'], () => changeTab('requests'))
screen.key(['2'], () => changeTab('infra'))
screen.key(['tab'], () => changeTab(tab === 'requests' ? 'infra' : 'requests'))
screen.key('p', () => {
  frozen = frozen ? null : [...requests]
  render()
})
screen.key(['up','down','pageup','pagedown'], (_, key) => {
  const move = { up:-1, down:1, pageup:-panel.height + 3, pagedown:panel.height - 3 }
  panel.scroll(move[key.name])
  screen.render()
})
screen.key(['escape','q','C-c'], () => { screen.destroy(); process.exit(0) })
screen.on('resize', refresh)
connect()
render()
