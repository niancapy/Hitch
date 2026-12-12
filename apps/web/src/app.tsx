import { useMemo, useState } from 'react'
import { Activity, ListTodo, MessageSquare, Moon, RefreshCw, ServerCog, ShieldCheck, Sun } from 'lucide-react'
import { Client } from './lib/client'
import { useResource } from './lib/resource'
import { Chat } from './views/chat'
import { Studio } from './views/studio'
import { Engine, useEngine } from './views/engine'
import { Tasks } from './views/tasks'
import { Events } from './views/events'
import { Approvals } from './views/approvals'
import { Button } from './components/ui/button'
import { Alert } from './components/ui/alert'
import { Settings, type Health } from './views/settings'
import { loadRuntimes, saveRuntimes, tokenFor, type Runtimes } from './lib/runtimes'
import { Separator } from './components/ui/separator'
import { Badge } from './components/ui/badge'

const nav = [
  ['对话', MessageSquare],
  ['任务看板', ListTodo],
  ['审批队列', ShieldCheck],
  ['实时事件', Activity],
  ['设置', ServerCog],
] as const

export function App() {
  const [state, setState] = useState(loadRuntimes)
  const [view, go] = useState(0)
  const profile = state.profiles.find((p) => p.id === state.active)!
  function save(next: Runtimes) {
    saveRuntimes(next)
    setState(next)
  }
  return (
    <Workspace
      key={profile.id + ':' + profile.url}
      {...{ state, save, view, go }}
      name={profile.name}
      url={profile.url}
    />
  )
}
function Workspace({
  state,
  save,
  view,
  go,
  name,
  url,
}: {
  state: Runtimes
  save: (next: Runtimes) => void
  view: number
  go: (i: number) => void
  name: string
  url: string
}) {
  const token = tokenFor(url)
  const client = useMemo(() => new Client(url, token), [url, token])
  const [rev, refresh] = useState(0),
    [task, setTask] = useState(''),
    [linked, setLinked] = useState(''),
    [live, setLive] = useState(false)
  const [dark, setDark] = useState(document.documentElement.classList.contains('dark'))
  const health = useResource<Health>(client, '/health', rev)
  const probe = useResource<{ status: string }[]>(client, '/api/tasks', rev)
  const running = probe.data?.filter((t) => t.status === 'running').length
  const engine = useEngine(client, rev, () => refresh((v) => v + 1))
  const status = health.error || engine.error ? '离线' : health.data && engine.data ? '在线' : '探测中'
  const statusButton = (
    <button className="runtime-status row" onClick={() => go(4)} title={name + ' · ' + status}>
      <i className={'dot shrink-0 ' + (status === '在线' ? 'online' : '')} />
      <span className="truncate">{name}</span>
      <small>{status}</small>
    </button>
  )
  function toggleTheme() {
    document.documentElement.classList.toggle('dark', !dark)
    localStorage.setItem('hitch.theme', dark ? 'light' : 'dark')
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#fafafa' : '#09090b')
    setDark(!dark)
  }
  const theme = (
    <Button variant="ghost" size="icon" aria-label="切换主题" onClick={toggleTheme}>
      {dark ? <Sun /> : <Moon />}
    </Button>
  )
  return (
    <div className="shell">
      <aside>
        <div className="brand">
          <img src="/icon.svg" alt="" />
          Hitch {health.data && <Badge>{health.data.mode}</Badge>}
        </div>
        <nav>
          {nav.map(([title, Icon], i) => (
            <button key={title} aria-current={view === i ? 'page' : undefined} onClick={() => go(i)}>
              <Icon />
              {title}
              {i === 1 && !!running && <small>{running}</small>}
              {i === 2 && !!health.data?.pendingApprovals && <em>{health.data.pendingApprovals}</em>}
              {i === 3 && live && <i className="dot online" />}
            </button>
          ))}
        </nav>
        <footer>
          <Separator />
          <div className="row">
            {statusButton}
            {theme}
          </div>
          <small>Enter 发送 · ⌘↵ 确认</small>
        </footer>
      </aside>
      <main>
        <header className="bar">
          <img className="mobile" src="/icon.svg" width="20" alt="Hitch" />
          <h1>{nav[view]![0]}</h1>
          {(view === 0 || view === 4) && <Engine {...engine} />}
          <Button
            className="ml-auto"
            size="icon"
            variant="ghost"
            aria-label="刷新"
            onClick={() => refresh((v) => v + 1)}
          >
            <RefreshCw />
          </Button>
          <div className="mobile">{theme}</div>
          {statusButton}
        </header>
        <Alert>
          {(health.error || probe.error) && (
            <>
              {health.error || probe.error} <button onClick={() => go(4)}>连接设置</button>
            </>
          )}
        </Alert>
        <div className="workspace">
          {engine.data?.roles ? <Studio client={client} runtime={engine.data} visible={view === 0}
            openTask={(id) => { setLinked(id); go(1) }} /> : <div hidden={view !== 0} className="chat-wrap">
            <Chat client={client} />
          </div>}
          {view === 1 && (
            <Tasks
              key={rev + ':' + linked}
              initial={linked}
              client={client}
              logs={(id) => {
                setTask(id)
                go(3)
              }}
            />
          )}
          {view === 2 && (
            <Approvals
              client={client}
              revision={rev}
              changed={() => refresh((v) => v + 1)}
              key={'approvals' + client.base.origin}
            />
          )}
          {view === 3 && <Events client={client} initial={task} active={setLive} />}
          {view === 4 && <Settings {...{ state, save, engine, health, rev, dark }} theme={toggleTheme} />}
        </div>
      </main>
    </div>
  )
}
