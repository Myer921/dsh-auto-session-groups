function loopbackHostname(hostname) {
  const value = String(hostname ?? '').toLowerCase()
  return value === 'localhost' || value === '::1' || value === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(value)
}

function loopbackAddress(address) {
  const value = String(address ?? '').toLowerCase()
  return value === '::1' || value === '::ffff:127.0.0.1' || /^127(?:\.\d{1,3}){3}$/.test(value)
}

function fallbackTrusted(req) {
  const host = req.headers?.host
  if (typeof host !== 'string') return false
  let hostUrl
  try {
    hostUrl = new URL(`http://${host}`)
  } catch {
    return false
  }
  if (!loopbackHostname(hostUrl.hostname) || !loopbackAddress(req.socket?.remoteAddress)) return false
  if (req.headers?.['sec-fetch-site'] === 'cross-site') return false
  const origin = req.headers?.origin
  if (origin === undefined) return true
  try {
    const originUrl = new URL(origin)
    if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') return false
    const originHost = new URL(`${originUrl.protocol}//${host}`)
    return originUrl.host.toLowerCase() === originHost.host.toLowerCase()
  } catch {
    return false
  }
}

export function isRequestTrusted(ctx, req) {
  let connection
  try {
    connection = ctx?.get?.('connection')
  } catch {
    return fallbackTrusted(req)
  }
  if (typeof connection?.isTrustedRequest === 'function') {
    try {
      return connection.isTrustedRequest({
        headers: req.headers,
        method: req.method,
        url: req.url,
        transport: 'http',
        signal: req.signal,
      }) === true
    } catch {
      return fallbackTrusted(req)
    }
  }
  if (typeof connection?.requestRejection === 'function') {
    try {
      return connection.requestRejection({ headers: req.headers }) !== 403
    } catch {
      return fallbackTrusted(req)
    }
  }
  return fallbackTrusted(req)
}
