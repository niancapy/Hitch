#!/usr/bin/env node
import { daemonFromEnvironment } from './from-environment.js'

async function main() {
  const daemon = daemonFromEnvironment(process.cwd(), process.env)
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
    void daemon.close().catch(error => { console.error(error.message); process.exitCode = 1 })
  })
  console.log((await daemon.start()).url)
}
main().catch(error => { console.error(error.message); process.exitCode = 1 })
