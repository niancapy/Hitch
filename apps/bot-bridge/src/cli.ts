#!/usr/bin/env node
import { loadConfig } from './config.js'
import { startServer } from './server.js'

try {
  const server = await startServer(loadConfig())
  let stopping = false
  const stop = () => {
    if (stopping) return
    stopping = true
    void server.close().catch(() => { console.error('Bridge shutdown failed'); process.exitCode = 1 })
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
} catch {
  console.error('Bridge startup failed. Check HITCH configuration and listen address.')
  process.exitCode = 1
}
