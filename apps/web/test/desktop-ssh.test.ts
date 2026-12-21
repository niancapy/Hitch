// @vitest-environment jsdom
// @vitest-environment-options {"url":"http://127.0.0.1:49153/"}
import { runInNewContext } from 'node:vm'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import desktop from '../../desktop/Program.cs?raw'
import connection from '../../desktop/Connection.cs?raw'
import { Client } from '../src/lib/client'
import { loadRuntimes, tokenFor } from '../src/lib/runtimes'

declare const jsdom: { window: Window }

const previous = 'http://127.0.0.1:49152'
const localOrigin = 'http://127.0.0.1:7421'

function script(name: string) {
  return desktop.split(`const string ${name} = """`)[1]!.split('""";')[0]!
}

function capture(origin: string) {
  return `(${script('CaptureRemote')})(${JSON.stringify(origin)})`
}

function restore(saved: unknown) {
  return `(${script('RestoreRemote')})(${JSON.stringify(location.origin)}, ${JSON.stringify(saved)})`
}

function evaluate(code: string, url = location.origin, frame = false): unknown {
  const context = { window: {}, location: new URL(url), localStorage, sessionStorage }
  return runInNewContext((frame ? '' : 'window.top = window;\n') + code, context, { timeout: 1000 })
}

it('resolves a bundled server before starting the local service helper', () => {
  expect(connection).toContain('ResolveServerDirectory')
  expect(connection).toContain('Path.Combine(directory.FullName, "server")')
  expect(connection).toContain('args.Add(Path.Combine(server, "service.js"))')
  expect(connection).toContain('args.Add(Path.Combine(server, "apps", "cli", "dist", "bin.js"))')
})

beforeEach(() => {
  vi.stubGlobal('localStorage', jsdom.window.localStorage)
  vi.stubGlobal('sessionStorage', jsdom.window.sessionStorage)
})

afterEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  vi.unstubAllGlobals()
})

it.each(['hitch.runtimes', 'hitch.connection'])('pins requests to the tunnel despite a saved local %s', async key => {
  const url = localOrigin
  const local = { id: 'saved', name: '本机', url }
  localStorage.setItem(key, JSON.stringify(key === 'hitch.runtimes' ? { profiles: [local], active: local.id } : { url }))
  localStorage.setItem('hitch.token.' + url, 'local-fixture')
  const startup = script('RemoteStartup')
  const chrome = { webview: { postMessage: vi.fn() } }
  runInNewContext('window.top = window;\n' + startup, { window: { chrome }, location, localStorage }, { timeout: 1000 })
  expect(chrome.webview).toBeUndefined()
  expect(localStorage.getItem('hitch.connection')).toBeNull()

  const state = loadRuntimes()
  const profile = state.profiles.find(item => item.id === state.active)!
  const fetch = vi.fn(async (_url: URL, _init: RequestInit) => Response.json([]))
  vi.stubGlobal('fetch', fetch)
  await new Client(profile.url, tokenFor(profile.url)).request('/api/tasks')
  const [request, options] = fetch.mock.calls[0]!
  expect(request.href).toBe('http://127.0.0.1:49153/api/tasks')
  expect(new Headers(options.headers).has('Authorization')).toBe(false)
})

it('carries only the previous tunnel token and root Studio draft to the new tunnel', async () => {
  const draft = JSON.stringify({
    version: 1, selected: 's1', cwd: '/repo', drafts: { 'session:s1': '未发送\n"); throw Error("script") //' },
  })
  localStorage.setItem('hitch.token.' + previous, 'ssh-fixture')
  localStorage.setItem('hitch.token.' + localOrigin, 'local-fixture')
  sessionStorage.setItem('hitch.studio.' + previous, draft)
  sessionStorage.setItem('hitch.studio.' + previous + '/other', 'other')
  sessionStorage.setItem('hitch.studio.' + localOrigin, 'local')
  const saved = evaluate(capture(previous), previous)
  expect(saved).toEqual({ Token: 'ssh-fixture', Studio: draft })

  localStorage.clear()
  sessionStorage.clear()
  evaluate(script('RemoteStartup'))
  evaluate(restore(saved))
  const profile = loadRuntimes().profiles[0]!
  const fetch = vi.fn(async (_url: URL, _init: RequestInit) => Response.json([]))
  vi.stubGlobal('fetch', fetch)
  await new Client(profile.url, tokenFor(profile.url)).request('/api/tasks')
  const [request, options] = fetch.mock.calls[0]!
  expect(request.origin).toBe(location.origin)
  expect(new Headers(options.headers).get('Authorization')).toBe('Bearer ssh-fixture')
  expect(sessionStorage.getItem('hitch.studio.' + location.origin)).toBe(draft)
  expect(tokenFor(localOrigin)).toBe('')
  expect(sessionStorage.getItem('hitch.studio.' + localOrigin)).toBeNull()
})

it.each([localOrigin, 'http://127.0.0.1:49154', 'https://127.0.0.1:49153', 'http://localhost:49153', 'iframe'])(
  'rejects capture and restore outside the expected top-level origin (%s)',
  source => {
    const frame = source === 'iframe'
    expect(evaluate(capture(previous), frame ? previous : source, frame)).toBeNull()
    evaluate(restore({ Token: 'ssh-fixture', Studio: 'private' }), frame ? location.origin : source, frame)
    expect(localStorage.length).toBe(0)
    expect(sessionStorage.length).toBe(0)
  },
)

it('does not replay credentials or a sent draft on reload, including before the startup hook is removed', () => {
  const startup = restore({ Token: 'old', Studio: 'unsent' })
  evaluate(startup)
  localStorage.removeItem('hitch.token.' + location.origin)
  sessionStorage.removeItem('hitch.studio.' + location.origin)
  evaluate(startup)
  expect(tokenFor('')).toBe('')
  expect(sessionStorage.getItem('hitch.studio.' + location.origin)).toBeNull()
  const cleared = evaluate(capture(location.origin))
  expect(cleared).toEqual({ Token: null, Studio: null })
  sessionStorage.clear()
  evaluate(restore(cleared))
  expect(tokenFor('')).toBe('')
  expect(sessionStorage.getItem('hitch.studio.' + location.origin)).toBeNull()
})
