const shortyFormat = (() => {
  const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 })
  const clock = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })

  function value(n, unit = '') {
    return n == null || !Number.isFinite(Number(n)) ? '—' : number.format(n) + unit
  }

  function bytes(n) {
    if (n == null) return '—'
    const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
    const i = Math.min(units.length - 1, Math.floor(Math.log(Math.max(1, n)) / Math.log(1024)))
    return value(n / 1024 ** i, ' ' + units[i])
  }

  function uptime(seconds) {
    if (seconds == null) return '—'
    if (seconds < 60) return Math.floor(seconds) + 's'
    if (seconds < 3600) return Math.floor(seconds / 60) + 'm'
    if (seconds < 86400) return Math.floor(seconds / 3600) + 'h ' + Math.floor(seconds % 3600 / 60) + 'm'
    return Math.floor(seconds / 86400) + 'd ' + Math.floor(seconds % 86400 / 3600) + 'h'
  }

  function tunnel(metrics) {
    function sum(name) {
      const samples = metrics?.[name]
      return samples?.length ? samples.reduce((n, s) => n + s.value, 0) : null
    }
    const connections = sum('cloudflared_tunnel_ha_connections')
    const rtts = metrics?.quic_client_smoothed_rtt
    const locations = metrics?.cloudflared_tunnel_server_locations ?? []
    const edges = locations.filter(s => s.value === 1).map(s => s.labels.location).filter(Boolean)
    return {
      status: connections == null ? 'Unknown' : connections > 0 ? 'Connected' : 'Disconnected',
      connections,
      requests: sum('cloudflared_tunnel_total_requests'),
      streams: sum('cloudflared_tunnel_active_streams'),
      rtt: rtts?.length ? sum('quic_client_smoothed_rtt') / rtts.length : null,
      edges: [...new Set(edges)].join(', ') || '—'
    }
  }

  return { value, bytes, uptime, tunnel, time: timestamp => clock.format(new Date(timestamp)) }
})()

if (typeof module !== 'undefined') module.exports = shortyFormat
