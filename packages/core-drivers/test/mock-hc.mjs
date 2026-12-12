import { appendFileSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const [root, verb, ...args] = process.argv.slice(2)
const screen = join(root, 'screen')
appendFileSync(join(root, 'calls'), JSON.stringify([verb, ...args]) + '\n')
switch (verb) {
  case 'run': writeFileSync(screen, '', { flag: 'wx' }); break
  case 'send': appendFileSync(screen, args[2]); break
  case 'status': process.stdout.write(readFileSync(join(root, 'status'))); break
  case 'read': process.stdout.write(readFileSync(screen)); break
  case 'kill': unlinkSync(screen); break
  default: throw new Error('Unexpected hc call')
}
