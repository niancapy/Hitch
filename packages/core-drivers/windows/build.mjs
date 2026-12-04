import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

if (process.platform === 'win32') {
  const compiler = join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe')
  execFileSync(compiler, ['/nologo', '/optimize+', '/platform:anycpu', '/target:exe', `/out:${join('dist', 'windows-job.exe')}`, join('windows', 'Job.cs')], {
    cwd: fileURLToPath(new URL('../', import.meta.url)), timeout: 30000, stdio: 'inherit',
  })
}
