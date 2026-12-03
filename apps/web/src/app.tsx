import { useEffect, useMemo, useRef, useState } from 'react'
import { Activity, ListTodo, MessageSquare, Moon, RefreshCw, ServerCog, ShieldCheck, Sun } from 'lucide-react'
import { Client, HttpError } from './lib/client'
import { useResource } from './lib/resource'
import { label } from './lib/format'
import { Chat } from './views/chat'
import { Engine } from './views/engine'
import { Tasks } from './views/tasks'
import { Events } from './views/events'
import { Approvals } from './views/approvals'
import { Button } from './components/ui/button'
import { Alert } from './components/ui/alert'
import { Input } from './components/ui/input'
import { Card, CardTitle } from './components/ui/card'
import { Separator } from './components/ui/separator'
import { Badge } from './components/ui/badge'

type NodeInfo = { id: string; status: string; activeRuns: number; maxConcurrency: number; tags: string[] }
type Health = {
  mode: string
  pid: number
  port: number
  uptimeMs: number
  pendingApprovals: number
  scheduler: { active: number; maxConcurrent: number; queued: number }
  nodes: NodeInfo[]
}
type Connection = { url: string; token: string }
function originOf(url: string) {
  try {
    return new Client(url).base.origin
  } catch {
    return null
  }
}
function persist(connection: Connection) {
  const key = 'hitch.token.' + new Client(connection.url).base.origin
  if (connection.token) localStorage.setItem(key, connection.token)
  else localStorage.removeItem(key)
  localStorage.setItem('hitch.connection', JSON.stringify({ url: connection.url }))
}
function readConnection(): Connection {
  const saved = JSON.parse(localStorage.getItem('hitch.connection') || '{"url":""}') as {
    url: string
    token?: string
  }
  if (saved.token !== undefined) persist({ url: saved.url, token: saved.token })
  return { url: saved.url, token: localStorage.getItem('hitch.token.' + originOf(saved.url)) ?? '' }
}
const nav = [
  ['对话', MessageSquare],
  ['任务看板', ListTodo],
  ['审批队列', ShieldCheck],
  ['实时事件', Activity],
  ['节点与配置', ServerCog],
] as const

function Settings({
  connection,
  save,
  health,
  client,
  rev,
}: {
  connection: Connection
  save: (c: Connection) => void
  health?: Health
  client: Client
  rev: number
}) {
  const nodes = useResource<NodeInfo[]>(client, '/api/nodes', rev)
  const [url, setUrl] = useState(connection.url),
    [token, setToken] = useState(connection.token),
    [show, toggle] = useState(false),
    [message, setMessage] = useState(''),
    [busy, setBusy] = useState(false)
  const pending = useRef<AbortController | null>(null)
  useEffect(() => () => pending.current?.abort(), [])
  const targetOrigin = originOf(url)
  async function connect(e: React.FormEvent) {
    e.preventDefault()
    pending.current?.abort()
    const controller = new AbortController()
    pending.current = controller
    setBusy(true)
    setMessage('')
    try {
      const next = { url: url.trim().replace(/\/+$/, ''), token: token.trim() }
      const probe = new Client(next.url, next.token)
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(probe.timeout)])
      await probe.request('/health', undefined, signal)
      signal.throwIfAborted()
      await probe.request('/api/tasks', undefined, signal)
      signal.throwIfAborted()
      save(next)
      setMessage('连接成功')
    } catch (e) {
      if (controller.signal.aborted) return
      setMessage(
        e instanceof HttpError
          ? e.message
          : '连接探测失败，请检查地址、网络与服务状态；跨源网关须允许当前页面来源和 Authorization 请求头。' +
              String(e),
      )
    } finally {
      if (!controller.signal.aborted) setBusy(false)
    }
  }
  return (
    <div className="settings stack">
      <Card>
        <CardTitle>Daemon</CardTitle>
        {health && (
          <dl>
            {Object.entries({
              模式: health.mode,
              端口: health.port,
              PID: health.pid,
              运行时长:
                Math.floor(health.uptimeMs / 60000) + 'm ' + (Math.floor(health.uptimeMs / 1000) % 60) + 's',
              调度: health.scheduler.active + ' / ' + health.scheduler.maxConcurrent,
              排队: health.scheduler.queued,
              待审批: health.pendingApprovals,
            }).map(([k, v]) => (
              <div key={k}>
                <dt>{k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
          </dl>
        )}
      </Card>
      <Card>
        <CardTitle>节点</CardTitle>
        <Alert>{nodes.error}</Alert>
        {nodes.data?.map((n) => (
          <div key={n.id} className="row wrap">
            <code>{n.id}</code>
            <Badge tone={n.status}>{label(n.status)}</Badge>
            <span>
              {n.activeRuns} / {n.maxConcurrency}
            </span>
            <small>{n.tags.join(' · ')}</small>
          </div>
        ))}
      </Card>
      <Card>
        <CardTitle>连接设置</CardTitle>
        <form className="stack" onSubmit={connect}>
          <label>
            Daemon Base URL
            <Input
              type="text"
              disabled={busy}
              placeholder="留空使用同源代理"
              value={url}
              onChange={(e) => {
                if (originOf(url) !== originOf(e.target.value)) setToken('')
                setUrl(e.target.value)
              }}
            />
          </label>
          <small>
            默认留空走同源代理（VITE_DAEMON_URL）。可填写同源路径前缀；跨源地址需目标反代或网关已放行 CORS。
          </small>
          <label>
            Bearer Token（可选）
            <Input
              type={show ? 'text' : 'password'}
              autoComplete="off"
              disabled={busy || !originOf(url)}
              value={token}
              onChange={(e) => setToken(e.target.value)}
            />
          </label>
          <div className="row">
            <Button variant="outline" onClick={() => toggle(!show)}>
              {show ? '隐藏' : '显示'}
            </Button>
            <Button
              variant="ghost"
              title="清除输入地址的 Bearer Token"
              disabled={!targetOrigin}
              onClick={() => {
                pending.current?.abort()
                setBusy(false)
                setMessage('')
                setToken('')
                if (targetOrigin === client.base.origin) save({ ...connection, token: '' })
                else localStorage.removeItem('hitch.token.' + targetOrigin)
              }}
            >
              清除
            </Button>
            <Button type="submit" disabled={busy}>
              保存并检测
            </Button>
          </div>
          <p role="status">{message}</p>
        </form>
      </Card>
    </div>
  )
}

export function App() {
  const [connection, configure] = useState<Connection>(readConnection)
  const client = useMemo(() => new Client(connection.url, connection.token), [connection])
  const [view, go] = useState(0),
    [rev, refresh] = useState(0),
    [task, setTask] = useState(''),
    [live, setLive] = useState(false)
  const [dark, setDark] = useState(document.documentElement.classList.contains('dark'))
  const health = useResource<Health>(client, '/health', rev)
  const probe = useResource<{ status: string }[]>(client, '/api/tasks', rev)
  const running = probe.data?.filter((t) => t.status === 'running').length
  const theme = (
    <Button
      variant="ghost"
      size="icon"
      aria-label="切换主题"
      onClick={() => {
        document.documentElement.classList.toggle('dark', !dark)
        localStorage.setItem('hitch.theme', dark ? 'light' : 'dark')
        document
          .querySelector('meta[name="theme-color"]')
          ?.setAttribute('content', dark ? '#fafafa' : '#09090b')
        setDark(!dark)
      }}
    >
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
            <i className={'dot ' + (health.data ? 'online' : '')} />
            <code>{health.data ? ':' + health.data.port : 'Daemon 离线'}</code>
            {theme}
          </div>
          <small>Enter 发送 · ⌘↵ 确认</small>
        </footer>
      </aside>
      <main>
        <header className="bar">
          <img className="mobile" src="/icon.svg" width="20" alt="Hitch" />
          <h1>{nav[view]![0]}</h1>
          {view === 0 && <Engine client={client} revision={rev} />}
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
          <button className="row" onClick={() => go(4)} aria-label="Daemon 状态">
            <i className={'dot ' + (health.data ? 'online' : '')} />
            <small>{health.data ? 'Daemon 在线' : 'Daemon'}</small>
          </button>
        </header>
        <Alert>
          {(health.error || probe.error) && (
            <>
              {health.error || probe.error} <button onClick={() => go(4)}>连接设置</button>
            </>
          )}
        </Alert>
        <div className="workspace" key={client.base.origin + client.base.pathname.replace(/\/+$/, '')}>
          <div hidden={view !== 0} className="chat-wrap">
            <Chat client={client} />
          </div>
          {view === 1 && (
            <Tasks
              key={rev}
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
          {view === 4 && (
            <Settings
              client={client}
              health={health.data}
              rev={rev}
              connection={connection}
              save={(next) => {
                persist(next)
                configure(next)
              }}
            />
          )}
        </div>
      </main>
    </div>
  )
}
