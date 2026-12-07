const test = require('node:test')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const http = require('node:http')
const { tmpdir } = require('node:os')
const path = require('node:path')
const { mkdtemp, writeFile, appendFile, rm } = require('node:fs/promises')
const { spawn } = require('node:child_process')
const { setTimeout: wait } = require('node:timers/promises')
const WebSocket = require('ws')

async function until(probe) {
  for (let retry = 0; retry < 100; retry++) {
    const result = await probe()
    if (result) return result
    await wait(100)
  }
  throw Error('Timed out waiting for collector observation')
}

test('ingest, WebSocket, polling, proxy log, Prometheus and source freshness agree', { timeout: 24000 }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'shorty-collector-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const logFile = path.join(dir, 'access.log')
  await writeFile(logFile, '')
  const processSample = [{ name: 'shorty', monit: { cpu: 2.5, memory: 9000 }, pm2_env: { status: 'online', restart_time: 3, pm_uptime: 10000 } }]
  await writeFile(path.join(dir, 'pm2'), "#!/bin/sh\nprintf '%s\\n' '" + JSON.stringify(processSample) + "'\n", { mode: 0o755 })
  let tunnelOnline = true
  const exporter = http.createServer((req, res) => {
    res.writeHead(tunnelOnline ? 200 : 503)
    res.end('cloudflared_tunnel_ha_connections 4\ncloudflared_tunnel_total_requests 125\n')
  })
  exporter.listen(0, '127.0.0.1')
  await once(exporter, 'listening')
  t.after(() => exporter.close())

  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.resolve(__dirname, '..'),
    env: { ...process.env, OBS_PORT: '0', METRICS_PORT: '0', NGINX_ACCESS_LOG: logFile,
      PATH: dir + ':' + process.env.PATH, CLOUDFLARED_METRICS_URL: 'http://127.0.0.1:' + exporter.address().port }
  })
  const closed = once(child, 'close')
  t.after(async () => { child.kill(); await closed })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  const port = async label => until(() => {
    if (child.exitCode !== null) throw Error(output)
    return output.match(new RegExp(label + '.*127\\.0\\.0\\.1:(\\d+)'))?.[1]
  })
  const url = 'http://127.0.0.1:' + await port('Observability')
  const metricsUrl = 'http://127.0.0.1:' + await port('Metrics') + '/metrics'
  const state = () => fetch(url + '/api/stats').then(r => r.json())
  const post = data => fetch(url + '/ingest', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) })
  const ready = await until(async () => { const s = await state(); return s.sources.pm2.status === 'ok' && s.sources.cloudflare.status === 'ok' && s })
  assert.equal(ready.pm2[0].memory, 9000)
  assert.equal(ready.cloudflare.cloudflared_tunnel_total_requests[0].value, 125)
  assert.equal(ready.stats.avgResponseTime, null)
  const observed = [
    { method: 'POST', path: '/url', status: 200, responseTime: 10, bytes: 17, outcome: 'link_created' },
    { method: 'POST', path: '/url', status: 400, responseTime: 50, bytes: 3 },
    { method: 'GET', path: '/abcdef', status: 302, responseTime: 5, bytes: 0, outcome: 'link_redirected' }
  ]
  for (const sample of observed) assert.equal((await post(sample)).status, 204)
  assert.equal((await post({ ...observed[0], status: 999 })).status, 400)

  const ws = new WebSocket(url.replace('http:', 'ws:'))
  t.after(() => ws.terminate())
  const messages = []
  ws.on('message', raw => messages.push(JSON.parse(raw)))
  const snapshot = await until(() => messages.find(m => m.type === 'snapshot'))
  assert.equal(snapshot.recentRequests.length, 3)
  assert.equal(snapshot.stats.totalRequests, 3)
  assert.equal(snapshot.stats.activeConnections, 1)
  assert.equal(snapshot.stats.p95, 50)
  assert.equal(snapshot.stats.avgResponseTime, 65 / 3)
  assert.equal(snapshot.stats.totalBytes, 20)
  const line = '127.0.0.1 - - [01/Jan/2026:00:00:00 +0000] "GET /abcdef?tracking=omit HTTP/1.1" 502 99 "-" "client"\n'
  await appendFile(logFile, line.slice(0, 40))
  await appendFile(logFile, line.slice(40))
  const row = await until(() => messages.find(m => m.type === 'request' && m.source === 'nginx'))
  assert.equal(row.path, '/abcdef')
  assert.equal(row.status, 502)
  const statsMessage = await until(() => messages.find(m => m.type === 'stats' && m.proxy.totalRequests === 1))
  const polling = await state()
  assert.equal(polling.proxy.totalBytes, 99)
  assert.equal(statsMessage.totalRequests, polling.stats.totalRequests)
  assert.equal(polling.stats.totalRequests, 3)
  assert.equal(polling.stats.errorCount, 1)
  const recent = await fetch(url + '/api/recent').then(r => r.json())
  assert.deepEqual(polling.recentRequests, recent.requests)
  const metrics = await fetch(metricsUrl).then(r => r.text())
  for (const line of [
    'http_requests_total{method="GET",route="/:shortId",status_code="302"} 1',
    'http_request_duration_seconds_sum{method="POST",route="/url"} 0.060000000000000005',
    'short_links_created_total 1', 'short_link_redirects_total 1', 'active_connections 1',
    'shorty_nginx_requests_total{status_code="502"} 1', 'shorty_nginx_response_bytes_total 99',
    'pm2_process_memory_bytes{name="shorty"} 9000'
  ]) assert.ok(metrics.includes(line), line)
  assert.ok(!metrics.includes('/abcdef'))
  tunnelOnline = false
  const offline = await until(async () => { const s = await state(); return s.sources.cloudflare.status === 'unavailable' && s })
  assert.equal(offline.cloudflare, null)
})
