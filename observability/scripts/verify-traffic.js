// Run on the origin laptop with Node 20+. Each uncached public response must appear
// once in both the live WebSocket stream and the collector's recent history.
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { randomUUID } = require('node:crypto')
const { setTimeout: delay } = require('node:timers/promises')
const WebSocket = require('ws')

async function verify() {
  const origin = process.argv[2] || 'https://shorty.dpdns.org'
  const collector = 'http://127.0.0.1:4000'
  const read = async path => {
    const response = await fetch(collector + path, { signal: AbortSignal.timeout(5000) })
    assert.equal(response.status, 200)
    return response.json()
  }
  const socket = new WebSocket('ws://127.0.0.1:4000', { handshakeTimeout: 5000 })
  const live = []
  socket.on('message', message => {
    const row = JSON.parse(message)
    if (row.type === 'request' && row.source === 'express') live.push(row)
  })
  try {
    await once(socket, 'open')
    const before = await read('/api/stats')
    const nonce = randomUUID()
    const responses = []
    const cases = [
      ['GET', '/', 302], ['GET', '/login', 200], ['GET', '/signup', 200],
      ['HEAD', '/readyz', 200], ['GET', '/readyz', 200],
      ['POST', '/user/login', 400], ['GET', '/verification/missing', 404],
    ]
    for (const [method, path, status] of cases) {
      const response = await fetch(new URL(path + '?verify=' + nonce, origin), {
        method, redirect: 'manual', signal: AbortSignal.timeout(20000),
        headers: { 'Cache-Control': 'no-cache' },
      })
      await response.arrayBuffer()
      assert.equal(response.status, status, method + ' ' + path)
      const id = response.headers.get('x-request-id')
      assert.ok(id, 'Missing origin request ID for ' + path)
      responses.push({ id, method, path, status })
    }
    assert.equal(new Set(responses.map(r => r.id)).size, cases.length)
    let recent
    for (let attempt = 0; attempt < 20; attempt++) {
      recent = (await read('/api/recent')).requests
      if (responses.every(r => live.some(v => v.requestId === r.id) && recent.some(v => v.requestId === r.id))) break
      await delay(100)
    }
    for (const rows of [live, recent]) {
      for (const { id, method, path, status } of responses) {
        const matches = rows.filter(r => r.requestId === id && r.source === 'express')
        assert.equal(matches.length, 1, 'Expected one observation for ' + id)
        const event = matches[0]
        assert.deepEqual([event.method, event.path, event.status], [method, path, status])
        assert.ok(Number.isFinite(event.responseTime) && event.responseTime >= 0)
        if (method === 'HEAD') assert.equal(event.bytes, 0)
      }
    }
    const after = await read('/api/stats')
    assert.ok(after.stats.totalRequests - before.stats.totalRequests >= cases.length)
    console.log(responses.length + ' HTTP responses matched REST history and live WebSocket events by request ID.')
    console.log('Application count delta:', after.stats.totalRequests - before.stats.totalRequests)
  } finally {
    socket.terminate()
  }
}

verify().catch(error => { console.error(error.message); process.exitCode = 1 })
