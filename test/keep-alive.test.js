'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')

const { startKeepAlive } = require('../utils/keep-alive')

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function fakeLogger() {
  const lines = { info: [], warn: [] }
  return { lines, info: msg => lines.info.push(msg), warn: msg => lines.warn.push(msg), debug() {}, error() {} }
}

test('on Render it pings its own /heart-beat, not a counter', async () => {
  const calls = []
  const stop = startKeepAlive({
    logger: fakeLogger(),
    env: { RENDER_EXTERNAL_URL: 'https://moe.example.com', KEEP_ALIVE_INTERVAL: '0.02' },
    fetch: async url => { calls.push(url); return { ok: true } }
  })
  await sleep(90)
  stop()
  const seen = calls.length
  await sleep(60)

  assert.ok(seen >= 2)
  assert.equal(calls.length, seen)
  assert.ok(calls.every(url => url === 'https://moe.example.com/heart-beat'))
})

test('KEEP_ALIVE_URL wins over RENDER_EXTERNAL_URL', async () => {
  const calls = []
  const stop = startKeepAlive({
    logger: fakeLogger(),
    env: { RENDER_EXTERNAL_URL: 'https://moe.example.com', KEEP_ALIVE_URL: 'https://other.example.com/ping', KEEP_ALIVE_INTERVAL: '0.02' },
    fetch: async url => { calls.push(url); return { ok: true } }
  })
  await sleep(50)
  stop()

  assert.ok(calls.length >= 1)
  assert.ok(calls.every(url => url === 'https://other.example.com/ping'))
})

test('no URL or KEEP_ALIVE_INTERVAL=0 means no pings', async () => {
  const calls = []
  const fetch = async url => { calls.push(url); return { ok: true } }
  const stops = [
    startKeepAlive({ logger: fakeLogger(), env: { KEEP_ALIVE_INTERVAL: '0.02' }, fetch }),
    startKeepAlive({ logger: fakeLogger(), env: { RENDER_EXTERNAL_URL: 'https://moe.example.com', KEEP_ALIVE_INTERVAL: '0' }, fetch })
  ]
  await sleep(50)
  stops.forEach(stop => stop())

  assert.deepEqual(calls, [])
})

test('a failed ping is logged and the next one still runs', async () => {
  const logger = fakeLogger()
  let calls = 0
  const stop = startKeepAlive({
    logger,
    env: { RENDER_EXTERNAL_URL: 'https://moe.example.com', KEEP_ALIVE_INTERVAL: '0.02' },
    fetch: async () => {
      calls++
      if (calls === 1) throw new Error('socket hang up')
      return { ok: false, status: 502 }
    }
  })
  await sleep(70)
  stop()

  assert.ok(calls >= 2)
  assert.match(logger.lines.warn[0], /failed: socket hang up/)
  assert.match(logger.lines.warn[1], /answered 502/)
})

test('a bad KEEP_ALIVE_INTERVAL is reported instead of silently ignored', () => {
  const logger = fakeLogger()
  const stop = startKeepAlive({ logger, env: { RENDER_EXTERNAL_URL: 'https://moe.example.com', KEEP_ALIVE_INTERVAL: 'ten' }, fetch: async () => ({ ok: true }) })
  stop()

  assert.match(logger.lines.warn[0], /must be 1-\d+ seconds/)
})

test('an interval too large for setInterval is refused, not clamped to 1 ms', async () => {
  const logger = fakeLogger()
  let calls = 0
  const stop = startKeepAlive({ logger, env: { RENDER_EXTERNAL_URL: 'https://moe.example.com', KEEP_ALIVE_INTERVAL: '2147484' }, fetch: async () => { calls++; return { ok: true } } })
  await sleep(30)
  stop()

  assert.equal(calls, 0)
  assert.match(logger.lines.warn[0], /must be 1-2147483 seconds/)
})

test('an invalid URL turns keep-alive off instead of crashing startup', () => {
  const logger = fakeLogger()
  const stop = startKeepAlive({ logger, env: { RENDER_EXTERNAL_URL: 'moe.example.com' }, fetch: async () => ({ ok: true }) })
  stop()

  assert.match(logger.lines.warn[0], /not a valid URL/)
})

test('the query string of KEEP_ALIVE_URL stays out of the logs', async () => {
  const logger = fakeLogger()
  const stop = startKeepAlive({ logger, env: { KEEP_ALIVE_URL: 'https://ping.example.com/hb?token=SECRET', KEEP_ALIVE_INTERVAL: '0.02' }, fetch: async () => ({ ok: false, status: 500 }) })
  await sleep(50)
  stop()

  assert.ok(logger.lines.warn.length >= 1)
  assert.ok([...logger.lines.info, ...logger.lines.warn].every(line => !line.includes('SECRET')))
})

test('stop aborts a ping that is still in flight', async () => {
  const logger = fakeLogger()
  let aborted = false
  const stop = startKeepAlive({
    logger,
    env: { RENDER_EXTERNAL_URL: 'https://moe.example.com', KEEP_ALIVE_INTERVAL: '0.02' },
    fetch: (url, { signal }) => new Promise((resolve, reject) => signal.addEventListener('abort', () => { aborted = true; reject(signal.reason) }))
  })
  await sleep(35)
  stop()
  await sleep(5)

  assert.equal(aborted, true)
  assert.deepEqual(logger.lines.warn, [])
})

test('distalk pings at startup and never logs the database URL', async () => {
  const dbUrl = 'mysql://user:SECRETPW@db.example.com:3306/distalk'
  const ok = fakeLogger()
  const queries = []
  let ended = 0
  startKeepAlive({ logger: ok, env: { DISTALK_DB_URL: dbUrl }, connectMysql: async url => {
    assert.equal(url, dbUrl)
    return { query: async q => { queries.push(q.sql) }, end: async () => { ended++ } }
  } })()
  await sleep(10)

  assert.deepEqual(queries, ['SHOW TABLES'])
  assert.equal(ended, 1)
  assert.deepEqual(ok.lines.info, ['distalk: database ping ok'])

  const failed = fakeLogger()
  startKeepAlive({ logger: failed, env: { DISTALK_DB_URL: dbUrl }, connectMysql: async () => {
    throw Object.assign(new Error(`Access denied for ${dbUrl}`), { code: 'ER_ACCESS_DENIED_ERROR' })
  } })()
  await sleep(10)

  assert.deepEqual(failed.lines.warn, ['distalk: database ping failed (ER_ACCESS_DENIED_ERROR)'])
})
