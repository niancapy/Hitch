#!/usr/bin/env node
import { run } from './commands.js'

run(process.argv.slice(2)).then(code => { process.exitCode = code }).catch(error => {
  console.error(error.message)
  process.exitCode = error.exitCode ?? 1
})
