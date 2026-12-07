const { isIP } = require('node:net')
const { METHODS } = require('node:http')
const geoip = require('geoip-lite')

const stableRoutes = new Set(['/', '/login', '/signup', '/logout', '/user', '/user/login',
  '/url', '/url/clear-all', '/readyz', '/style.css', '/favicon.ico'])
const methods = new Set(METHODS)
const sampleLimit = 5000

function routeFor(path, method) {
  const route = path.replace(/\/+$/, '').toLowerCase() || '/'
  if (stableRoutes.has(route)) return route
  if (route.startsWith('/assets/')) return '/assets/*'
  if (/^\/url\/analytics\/[^/]+$/.test(route)) return '/url/analytics/:shortId'
  if (['GET', 'HEAD'].includes(method) && /^\/[^/]+$/.test(route)) return '/:shortId'
  return '(unmatched)'
}

function normalize(input) {
  if (!input || (input.source !== undefined && input.source !== 'express')) return null
  const { method, status, responseTime = null, bytes = null, ip = null, requestId = null, outcome = null } = input
  if (!methods.has(method) || !Number.isInteger(status) || status < 100 || status > 599) return null
  if (typeof input.path !== 'string' || !input.path.startsWith('/') || /[\x00-\x1f\x7f]/.test(input.path)) return null
  if (responseTime !== null && (!Number.isFinite(responseTime) || responseTime < 0)) return null
  if (bytes !== null && (!Number.isSafeInteger(bytes) || bytes < 0)) return null
  if (ip !== null && (typeof ip !== 'string' || !isIP(ip))) return null
  if (requestId !== null && (typeof requestId !== 'string' || !/^[\w.-]{1,100}$/.test(requestId))) return null
  if (![null, 'link_created', 'link_redirected'].includes(outcome)) return null
  const path = input.path.split(/[?#]/, 1)[0]
  return { method, path: path.slice(0, 512), route: routeFor(path, method), status, responseTime, bytes, ip, requestId, outcome, source: 'express' }
}

// A slot's epoch distinguishes the current bucket from its previous use, including after laptop sleep.
class TimeBuckets {
  constructor(length, period) {
    this.slots = Array(length)
    this.period = period
  }
  add(now, status) {
    const epoch = Math.floor(now / this.period)
    const index = epoch % this.slots.length
    if (this.slots[index]?.epoch !== epoch) this.slots[index] = { epoch, total: 0 }
    const slot = this.slots[index]
    slot.total++
    slot[status] = (slot[status] || 0) + 1
  }
  series(now, key = 'total') {
    const current = Math.floor(now / this.period)
    return Array.from({ length: this.slots.length }, (_, i) => {
      const epoch = current - this.slots.length + i + 1
      const slot = this.slots[epoch % this.slots.length]
      return slot?.epoch === epoch ? slot[key] || 0 : 0
    })
  }
}

class Traffic {
  constructor() {
    this.started = Date.now()
    this.requests = 0
    this.errors = 0
    this.duration = 0
    this.timed = 0
    this.bytes = 0
    this.byteSamples = 0
    this.lastId = 0
    this.sample = []
    this.clientSample = []
    this.countries = new Map()
    this.routes = new Map()
    this.seenIds = new Set()
    this.recentRequests = []
    this.methods = Object.create(null)
    this.statuses = Object.create(null)
    this.minutes = new TimeBuckets(10, 60000)
    this.seconds = new TimeBuckets(60, 1000)
    this.proxy = { totalRequests: 0, errorCount: 0, totalBytes: 0 }
  }
  record(event, now = Date.now()) {
    if (event.source === 'express' && event.requestId) {
      if (this.seenIds.has(event.requestId)) return null
      this.seenIds.add(event.requestId)
      if (this.seenIds.size > sampleLimit) this.seenIds.delete(this.seenIds.values().next().value)
    }
    const lookup = event.ip && geoip.lookup(event.ip)
    const geo = lookup ? { country: lookup.country, city: lookup.city || null } : null
    const row = { ...event, geo, id: ++this.lastId, type: 'request', timestamp: new Date(now).toISOString() }
    this.recentRequests.unshift(row)
    if (this.recentRequests.length > 200) this.recentRequests.pop()
    if (row.source === 'nginx') {
      this.proxy.totalRequests++
      this.proxy.errorCount += Number(row.status >= 400)
      this.proxy.totalBytes += row.bytes
      return row
    }

    this.requests++
    this.errors += Number(row.status >= 400)
    this.methods[row.method] = (this.methods[row.method] || 0) + 1
    this.statuses[row.status] = (this.statuses[row.status] || 0) + 1
    const group = Math.floor(row.status / 100) + 'xx'
    this.minutes.add(now, group)
    this.seconds.add(now, group)
    const route = this.routes.get(row.route) || { path: row.route, count: 0, errors: 0, duration: 0, timed: 0 }
    this.routes.set(row.route, route)
    route.count++
    route.errors += Number(row.status >= 400)
    if (row.responseTime !== null) {
      this.duration += row.responseTime
      this.timed++
      route.duration += row.responseTime
      route.timed++
      this.sample.push(row.responseTime)
      if (this.sample.length > sampleLimit) this.sample.shift()
    }
    if (row.bytes !== null) {
      this.bytes += row.bytes
      this.byteSamples++
    }
    this.clientSample.push(row.ip)
    if (this.clientSample.length > sampleLimit) this.clientSample.shift()
    if (geo?.country) this.countries.set(geo.country, (this.countries.get(geo.country) || 0) + 1)
    return row
  }
  stats(activeConnections, now = Date.now()) {
    const sorted = [...this.sample].sort((a, b) => a - b)
    const percentile = p => sorted[Math.ceil(p * sorted.length) - 1] ?? null
    const ips = new Map()
    for (const ip of this.clientSample) if (ip) ips.set(ip, (ips.get(ip) || 0) + 1)
    const top = (counts, key) => [...counts].sort((a, b) => b[1] - a[1]).slice(0, 8)
      .map(([name, count]) => ({ [key]: name, count }))
    return {
      totalRequests: this.requests, errorCount: this.errors,
      avgResponseTime: this.timed ? this.duration / this.timed : null,
      errorRate: this.requests ? 100 * this.errors / this.requests : 0,
      p50: percentile(.5), p95: percentile(.95), p99: percentile(.99), latencySamples: this.timed,
      activeConnections, methodCounts: this.methods, statusCounts: this.statuses,
      requestsPerMinute: this.minutes.series(now), requestsPerSecond: this.seconds.series(now),
      statusSeries: Object.fromEntries(['2xx', '3xx', '4xx', '5xx'].map(group => [group, this.minutes.series(now, group)])),
      topRoutes: [...this.routes.values()].sort((a, b) => b.count - a.count).slice(0, 10)
        .map(r => ({ path: r.path, count: r.count, errors: r.errors, avgTime: r.timed ? r.duration / r.timed : null })),
      topIPs: top(ips, 'ip'), topCountries: top(this.countries, 'country'),
      totalBytes: this.bytes, byteSamples: this.byteSamples, uptime: now - this.started
    }
  }
}

module.exports = { normalize, Traffic }
