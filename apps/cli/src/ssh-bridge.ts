import { sshBridge } from './ssh.js'

sshBridge(process.argv.slice(2), process.stdin, process.stdout).catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
