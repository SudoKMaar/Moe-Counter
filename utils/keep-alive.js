'use strict'

const { DAY } = require('../db/stats')

// Render's free plan spins a web service down after 15 minutes without inbound traffic
const DEFAULT_INTERVAL_SECONDS = 14 * 60
// setInterval clamps anything above 2^31-1 ms to 1 ms
const MAX_INTERVAL_SECONDS = Math.floor((2 ** 31 - 1) / 1000)
const DISTALK_INTERVAL = 10 * DAY

function keepAliveUrl(env) {
  try {
    if (env.KEEP_ALIVE_URL) return new URL(env.KEEP_ALIVE_URL)
    if (env.RENDER_EXTERNAL_URL) return new URL('/heart-beat', env.RENDER_EXTERNAL_URL)
  } catch {
    return null
  }
  return undefined
}

function startKeepAlive({ logger, env = process.env, fetch = globalThis.fetch, connectMysql }) {
  const timers = []
  const stopped = new AbortController()
  const url = keepAliveUrl(env)
  const seconds = Number(env.KEEP_ALIVE_INTERVAL || DEFAULT_INTERVAL_SECONDS)

  if (url === null) {
    logger.warn('keep-alive: off, KEEP_ALIVE_URL / RENDER_EXTERNAL_URL is not a valid URL')
  } else if (url && seconds > 0 && seconds <= MAX_INTERVAL_SECONDS) {
    // Query strings can carry tokens, keep them out of the logs
    const label = url.origin + url.pathname
    const ping = async () => {
      try {
        const res = await fetch(url.href, { signal: AbortSignal.any([stopped.signal, AbortSignal.timeout(30_000)]) })
        if (!res.ok) logger.warn(`keep-alive: ${label} answered ${res.status}`)
      } catch (error) {
        if (!stopped.signal.aborted) logger.warn(`keep-alive: ${label} failed: ${error.message}`)
      }
    }
    timers.push(setInterval(ping, seconds * 1000).unref())
    logger.info(`keep-alive: pinging ${label} every ${seconds}s`)
  } else if (url && seconds !== 0) {
    logger.warn(`keep-alive: off, KEEP_ALIVE_INTERVAL must be 1-${MAX_INTERVAL_SECONDS} seconds (got "${env.KEEP_ALIVE_INTERVAL}")`)
  }

  // Keeps the Distalk MySQL database from idling out. Also runs at startup, since a restart resets the interval
  if (env.DISTALK_DB_URL) {
    const connect = connectMysql || (dbUrl => require('mysql2/promise').createConnection(dbUrl))
    const pingDistalk = async () => {
      let connection
      try {
        connection = await connect(env.DISTALK_DB_URL)
        await connection.query({ sql: 'SHOW TABLES', timeout: 30_000 })
        logger.info('distalk: database ping ok')
      } catch (error) {
        // Never log the error message: driver errors can echo the connection URL
        logger.warn(`distalk: database ping failed (${error.code || error.name || 'unknown error'})`)
      } finally {
        await connection?.end().catch(() => {})
      }
    }
    pingDistalk()
    timers.push(setInterval(pingDistalk, DISTALK_INTERVAL).unref())
  }

  return () => {
    timers.forEach(clearInterval)
    stopped.abort()
  }
}

module.exports = { startKeepAlive }
