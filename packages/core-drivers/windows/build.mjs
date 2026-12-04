import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

if (process.platform === 'win32') {
  const root = fileURLToPath(new URL('../', import.meta.url))
  const distDir = join(root, 'dist')
  mkdirSync(distDir, { recursive: true })
  const tempName = `windows-job.${process.pid}.${randomUUID()}.exe`
  const tempPath = join(distDir, tempName)
  const targetPath = join(distDir, 'windows-job.exe')
  const compiler = join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe')
  const sleep = new Int32Array(new SharedArrayBuffer(4))
  try {
    execFileSync(compiler, ['/nologo', '/optimize+', '/platform:anycpu', '/target:exe', `/out:${join('dist', tempName)}`, join('windows', 'Job.cs')], {
      cwd: root, timeout: 30000, stdio: 'inherit',
    })
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(tempPath, targetPath)
        break
      } catch (error) {
        const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
        if ((code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') && attempt < 20) {
          Atomics.wait(sleep, 0, 0, 25)
          continue
        }
        throw error
      }
    }
  } finally {
    rmSync(tempPath, { force: true })
  }
}
