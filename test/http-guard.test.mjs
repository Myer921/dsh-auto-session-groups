import test from 'node:test'
import assert from 'node:assert/strict'
import { isRequestTrusted } from '../lib/http-guard.js'

function request({
  host = '127.0.0.1:3085',
  remoteAddress = '127.0.0.1',
  origin,
  site,
  method = 'GET',
  url = '/dsh-auto-session-groups/api/state',
} = {}) {
  return {
    headers: {
      host,
      ...(origin === undefined ? {} : { origin }),
      ...(site === undefined ? {} : { 'sec-fetch-site': site }),
    },
    socket: { remoteAddress },
    method,
    url,
    signal: undefined,
  }
}

test('可信局域网 Host 由 DSH connection 放行', () => {
  let seen
  const ctx = {
    get: key => key === 'connection' ? {
      isTrustedRequest: facts => {
        seen = facts
        return facts.headers.host === '100.112.233.118:3086'
      },
    } : undefined,
  }
  const req = request({
    host: '100.112.233.118:3086',
    remoteAddress: '10.0.0.2',
    origin: 'http://100.112.233.118:3086',
    site: 'same-origin',
  })
  assert.equal(isRequestTrusted(ctx, req), true)
  assert.equal(seen.headers, req.headers)
  assert.equal(seen.method, 'GET')
  assert.equal(seen.url, req.url)
})

test('恶意 Host 仍由 DSH connection 拒绝', () => {
  const ctx = { get: () => ({ isTrustedRequest: () => false }) }
  assert.equal(isRequestTrusted(ctx, request({ host: 'evil.example' })), false)
})

test('旧 requestRejection API 只把 403 当拒绝', () => {
  assert.equal(isRequestTrusted({ get: () => ({ requestRejection: () => 403 }) }, request()), false)
  assert.equal(isRequestTrusted({ get: () => ({ requestRejection: () => undefined }) }, request()), true)
})

test('connection 抛错时回退到回环同源围栏', () => {
  const ctx = { get: () => ({ isTrustedRequest: () => { throw new Error('not ready') } }) }
  assert.equal(isRequestTrusted(ctx, request({ origin: 'http://127.0.0.1:3085' })), true)
  assert.equal(isRequestTrusted(ctx, request({ host: '100.112.233.118:3086', remoteAddress: '10.0.0.2' })), false)
})

test('无 connection 时回退围栏拒绝远程与跨站请求', () => {
  const ctx = { get: () => undefined }
  assert.equal(isRequestTrusted(ctx, request()), true)
  assert.equal(isRequestTrusted(ctx, request({ remoteAddress: '10.0.0.2' })), false)
  assert.equal(isRequestTrusted(ctx, request({ site: 'cross-site' })), false)
  assert.equal(isRequestTrusted(ctx, request({ origin: 'https://evil.example' })), false)
})
