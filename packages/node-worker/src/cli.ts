#!/usr/bin/env node
import { NodeWorker, readOptions } from './index.js'

async function main() {
  const config = readOptions(process.argv.slice(2), process.env)
  if (!config) {
    console.log('hitch-node-worker --id ID --url URL [--token TOKEN] [--tags TAGS] [--max-concurrency N] [--repo-root DIR] [--vault-dir DIR]')
    return
  }
  const worker = new NodeWorker(config)
  const stop = () => { void worker.stop().catch(error => console.error(String(error))) }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try { await worker.start() }
  finally { process.off('SIGINT', stop); process.off('SIGTERM', stop) }
}
main().catch(error => { console.error(String(error)); process.exitCode = 1 })
