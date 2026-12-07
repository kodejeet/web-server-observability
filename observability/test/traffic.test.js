const test = require('node:test')
const assert = require('node:assert/strict')
const { normalize, Traffic } = require('../traffic')

const sample = { method: 'GET', path: '/some-slug?token=private', status: 302, responseTime: 1.25, ip: '127.0.0.1', requestId: 'one' }

test('validation, bounded routes and retry accounting', () => {
  const traffic = new Traffic()
  const one = normalize(sample)
  assert.equal(one.path, '/some-slug')
  assert.equal(one.route, '/:shortId')
  assert.equal(normalize({ ...sample, path: '/URL/analytics/ABC/' }).route, '/url/analytics/:shortId')
  assert.equal(normalize({ ...sample, path: '/assets/example.png' }).route, '/assets/*')
  for (const change of [{ status: '200' }, { responseTime: -1 }, { bytes: '10' }, { ip: {} }, { method: 'constructor' }, { source: 'nginx' }]) {
    assert.equal(normalize({ ...sample, ...change }), null)
  }
  traffic.record(one)
  assert.equal(traffic.record(one), null)
  traffic.record(normalize({ ...sample, requestId: 'two', responseTime: null, bytes: 0, status: 404 }))
  traffic.record({ ...one, source: 'nginx', status: 502, bytes: 55, responseTime: null })
  const stats = traffic.stats(2)
  assert.equal(stats.totalRequests, 2)
  assert.equal(stats.errorRate, 50)
  assert.equal(stats.avgResponseTime, 1.25)
  assert.equal(stats.p95, 1.25)
  assert.equal(stats.byteSamples, 1)
  assert.equal(stats.topRoutes[0].avgTime, 1.25)
  assert.deepEqual(traffic.proxy, { totalRequests: 1, errorCount: 1, totalBytes: 55 })
})

test('idle second and minute buckets expire independently, including after sleep', () => {
  const traffic = new Traffic()
  const now = 200000 * 60000
  traffic.record(normalize(sample), now)
  assert.equal(traffic.stats(0, now + 1000).requestsPerSecond.at(-2), 1)
  assert.equal(traffic.stats(0, now + 60000).requestsPerMinute.at(-2), 1)
  assert.equal(traffic.stats(0, now + 60000).statusSeries['3xx'].at(-2), 1)
  assert.ok(traffic.stats(0, now + 60000).requestsPerSecond.every(x => x === 0))
  assert.ok(traffic.stats(0, now + 86400000).requestsPerMinute.every(x => x === 0))
  assert.equal(traffic.stats(0, now + 86400000).totalRequests, 1)
})
