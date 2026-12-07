'use strict'

const { value, bytes, uptime, tunnel, time } = shortyFormat
const byId = id => document.getElementById(id)
const set = (id, text) => { byId(id).textContent = text }
const colors = ['#7be4c3', '#83aeff', '#ffc78b', '#ff929b', '#c9a9ed', '#88c8dd', '#d7dcb0']
const classes = ['2xx', '3xx', '4xx', '5xx']
const feedLimit = 100
let events = []
let frozen = null
let live = false
let polling = false
let series = {}

function element(tag, text, className) {
  const el = document.createElement(tag)
  if (text != null) el.textContent = text
  if (className) el.className = className
  return el
}

function pairs(id, entries) {
  const rows = entries.map(([label, text]) => {
    const row = element('div')
    row.append(element('dt', label), element('dd', text))
    return row
  })
  byId(id).replaceChildren(...(rows.length ? rows : [element('div', 'Waiting for samples', 'empty')]))
}

function table(id, rows, columns, empty) {
  const body = byId(id)
  if (!rows.length) {
    const row = element('tr')
    const cell = element('td', empty, 'empty')
    cell.colSpan = columns
    row.append(cell)
    body.replaceChildren(row)
    return
  }
  body.replaceChildren(...rows.map(cells => {
    const row = element('tr')
    for (const item of cells) {
      const cell = element('td')
      if (item instanceof Node) cell.append(item)
      else cell.textContent = item
      row.append(cell)
    }
    return row
  }))
}

function drawTraffic() {
  const chart = byId('traffic')
  const width = chart.clientWidth
  const height = chart.clientHeight
  if (!width || !height) return
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  function shape(tag, attrs, text) {
    const el = document.createElementNS(svg.namespaceURI, tag)
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v)
    if (text != null) el.textContent = text
    svg.append(el)
  }
  const peak = Math.max(1, ...Object.values(series).flat())
  const ceiling = peak <= 2 ? peak : Math.ceil(peak / 2) * 2
  const left = Math.max(28, String(ceiling).length * 7 + 6)
  const baseline = height - 5
  const y = n => baseline - n / ceiling * (height - 17)
  const x = i => left + (width - left - 4) * i / 9
  for (const tick of new Set([0, Math.floor(ceiling / 2), ceiling])) {
    shape('line', { x1:left, x2:width, y1:y(tick), y2:y(tick), stroke:'#3b4857', 'stroke-dasharray':'3 4' })
    shape('text', { x:1, y:y(tick) + 3, fill:'#a9b8c7', 'font-size':10, 'font-family':'monospace' }, tick)
  }
  for (const [i, key] of classes.entries()) {
    const samples = series[key] ?? []
    if (!samples.some(n => n > 0)) continue
    shape('polyline', { points:samples.map((n, j) => x(j) + ',' + y(n)).join(' '), fill:'none', stroke:colors[i], 'stroke-width':2 })
    samples.forEach((n, j) => { if (n) shape('circle', { cx:x(j), cy:y(n), r:2.5, fill:colors[i] }) })
  }
  chart.replaceChildren(svg)
  chart.setAttribute('aria-label', classes.map(key => key + ' ' + (series[key] ?? []).join(', ')).join('. '))
}

function renderStats(s) {
  set('total', value(s.totalRequests))
  set('error-rate', value(s.errorRate, '%'))
  set('errors', value(s.errorCount) + ' responses with 4xx or 5xx')
  set('mean', value(s.avgResponseTime, ' ms'))
  set('bytes', s.byteSamples ? bytes(s.totalBytes) : '—')
  set('coverage', value(s.byteSamples) + ' measured responses')
  set('uptime', 'Collector up ' + uptime(s.uptime / 1000))
  set('viewers', value(s.activeConnections) + ' dashboard connections')
  set('rps', value(s.requestsPerSecond?.at(-1)))
  series = s.statusSeries ?? {}
  drawTraffic()
  byId('latencies').replaceChildren(...['p50', 'p95', 'p99'].map(p => {
    const row = element('div')
    const track = element('div', null, 'track')
    const bar = element('i')
    bar.style.width = (s[p] / (s.p99 || 1) * 100) + '%'
    track.append(bar)
    row.append(element('dt', p.toUpperCase()), track, element('dd', value(s[p], ' ms')))
    return row
  }))
  const methods = Object.entries(s.methodCounts).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1])
  pairs('methods', methods.map(([key, n]) => [key, value(n)]))
  const total = methods.reduce((sum, [, n]) => sum + n, 0)
  let start = 0
  const slices = methods.map(([, n], index) => {
    const end = start + n / total * 100
    const slice = colors[index % colors.length] + ' ' + start + '% ' + end + '%'
    start = end
    return slice
  })
  byId('donut').style.background = total ? 'conic-gradient(' + slices.join(',') + ')' : ''
  byId('methods').querySelectorAll('dt').forEach((dt, index) => { dt.style.color = colors[index % colors.length] })
  pairs('statuses', Object.entries(s.statusCounts).map(([key, n]) => [key, value(n)]))
  pairs('ips', s.topIPs.map(item => [item.ip, value(item.count)]))
  table('routes', s.topRoutes.map(item => [item.path, value(item.count), value(item.avgTime, ' ms'), value(item.errors)]), 4, 'Waiting for routes')
}

function renderFeed() {
  const source = byId('source').value
  const filtered = (frozen ?? events).filter(e => !source || e.source === source)
  set('feed-count', (frozen ? 'Paused · ' : '') + value(filtered.length) + ' recent events')
  table('events', filtered.map(e => {
    const path = element('span', e.path, 'event-path')
    path.title = e.path
    const location = e.geo ? [e.geo.country, e.geo.city].filter(Boolean).join(' · ') : '—'
    return [time(e.timestamp), element('span', e.method, 'verb' + (['GET','HEAD'].includes(e.method) ? '' : ' write')),
      path, element('span', e.status, 's' + Math.floor(e.status / 100)), value(e.responseTime, ' ms'),
      e.ip ?? '—', location, e.source]
  }), 8, source ? 'No recent events from this source' : 'Waiting for requests')
}

function renderSources(sources) {
  for (const [key, id] of [['nginx','nginx-state'], ['pm2','pm2-state'], ['cloudflare','cf-state']]) {
    const source = sources[key]
    const labels = { ok:'Collecting', unavailable:'Unavailable', waiting:'Waiting' }
    set(id, labels[source?.status] ?? 'Waiting')
    byId(id).title = source?.updatedAt ? 'Last update ' + time(source.updatedAt) : ''
  }
}

function renderPm2(processes) {
  table('processes', (processes ?? []).map(p => [p.name,
    element('span', p.status, p.status === 'online' ? 's2' : 's4'), value(p.cpu, '%'), bytes(p.memory),
    value(p.restarts), p.status === 'online' && p.uptime ? uptime((Date.now() - p.uptime) / 1000) : '—'
  ]), 6, processes ? 'No managed processes' : 'PM2 data unavailable')
}

function renderTunnel(metrics) {
  const cf = tunnel(metrics)
  pairs('tunnel', [['Connection', cf.status], ['HA connections', value(cf.connections)], ['Requests', value(cf.requests)],
    ['Active streams', value(cf.streams)], ['Mean QUIC RTT', value(cf.rtt, ' ms')], ['Edge locations', cf.edges]])
}

function renderSystem(sys) {
  set('hostname', sys?.hostname ?? '')
  pairs('system', [['CPU', value(sys?.cpu, '%')], ['Memory', value(sys?.memPercent, '%')],
    ['Load (1m / 5m)', sys?.loadAvg?.slice(0, 2).join(' / ') ?? '—'], ['CPU cores', value(sys?.cores)], ['Uptime', uptime(sys?.uptime)]])
}

function renderProxy(proxy) {
  pairs('proxy', [['Logged requests', value(proxy.totalRequests)], ['4xx / 5xx', value(proxy.errorCount)], ['Body bytes', bytes(proxy.totalBytes)]])
}

function snapshot(data) {
  renderStats(data.stats)
  renderPm2(data.pm2)
  renderSystem(data.system)
  renderTunnel(data.cloudflare)
  renderSources(data.sources)
  renderProxy(data.proxy)
  events = data.recentRequests.slice(0, feedLimit)
  renderFeed()
}

function status(text) {
  set('connection', text)
  byId('connection').dataset.state = text
}

function connect() {
  const url = new URL(location.href)
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
  url.pathname = '/'
  url.hash = ''
  url.search = ''
  const ws = new WebSocket(url)
  ws.onmessage = ({data}) => {
    const msg = JSON.parse(data)
    switch (msg.type) {
      case 'snapshot':
        snapshot(msg)
        live = true
        status('Live')
        break
      case 'request':
        events.unshift(msg)
        events.length = Math.min(events.length, feedLimit)
        if (!frozen) renderFeed()
        break
      case 'stats':
        renderStats(msg)
        if (msg.sources) renderSources(msg.sources)
        if (msg.proxy) renderProxy(msg.proxy)
        break
      case 'pm2': renderPm2(msg.processes); break
      case 'cloudflare': renderTunnel(msg.metrics); break
      case 'system': renderSystem(msg.metrics); break
    }
  }
  ws.onclose = () => {
    live = false
    status('Reconnecting')
    poll()
    setTimeout(connect, 3000)
  }
}

async function poll() {
  if (live || polling) return
  polling = true
  try {
    const response = await fetch('/api/stats', { cache:'no-store', signal:AbortSignal.timeout(3000) })
    if (!response.ok) throw new Error('Collector unavailable')
    const data = await response.json()
    if (!live) {
      snapshot(data)
      status('Polling')
    }
  } catch {
    if (!live) status('Offline')
  } finally {
    polling = false
  }
}

byId('source').addEventListener('change', renderFeed)
byId('pause').addEventListener('click', () => {
  frozen = frozen ? null : [...events]
  byId('pause').setAttribute('aria-pressed', String(Boolean(frozen)))
  set('pause', frozen ? 'Resume feed' : 'Pause feed')
  renderFeed()
})
new ResizeObserver(drawTraffic).observe(byId('traffic'))
renderFeed()
connect()
poll()
setInterval(poll, 2000)
