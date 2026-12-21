import { useEffect, useMemo, useState } from 'react'
import type { Task } from '@hitch/shared'
import { Activity, ListTodo, MessageSquare, Moon, RefreshCw, Settings2, ShieldCheck, Sun, PanelLeft, SquarePen } from 'lucide-react'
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
import { Sheet, SheetContent, SheetTitle } from './components/ui/sheet'

const nav = [
  ['对话', MessageSquare],
  ['任务看板', ListTodo],
  ['审批队列', ShieldCheck],
  ['实时事件', Activity],
  ['设置', Settings2],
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
    [approvalTask, setApprovalTask] = useState(''),
    [live, setLive] = useState(false)
  const [dark, setDark] = useState(document.documentElement.classList.contains('dark'))
  const [collapsed, collapse] = useState(false)
  const [drawer, setDrawer] = useState(false)
  const [searchRequested, requestSearch] = useState(false)
  const [rail, setRail] = useState<HTMLDivElement | null>(null)
  const [heading, setHeading] = useState<HTMLDivElement | null>(null)
  const [fresh, start] = useState(0)
  const [taskRevision, updateTasks] = useState(0)
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null)
  const health = useResource<Health>(client, '/health', rev + taskRevision, undefined, true)
  const probe = useResource<Task[]>(client, '/api/tasks', rev + taskRevision, undefined, true)
  const running = probe.data?.filter((t) => t.status === 'running').length
  const engine = useEngine(client, rev, () => refresh((v) => v + 1))
  const tasksChanged = () => updateTasks(value => value + 1)
  const openApprovals = (id: string) => navigate(2, id)
  function navigate(page: number, approvalId = '') { setApprovalTask(approvalId); setDrawer(false); go(page) }
  function newChat() { start(value => value + 1); navigate(0) }
  useEffect(() => {
    function shortcuts(event: KeyboardEvent) {
      if (!(event.ctrlKey || event.metaKey) || event.isComposing || document.querySelector('[role="dialog"]')) return
      if (event.shiftKey && event.key.toLowerCase() === 'o') {
        event.preventDefault()
        newChat()
      } else if (engine.data?.roles && !event.shiftKey && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        if (window.innerWidth < 1024) setDrawer(true)
        else collapse(false)
        requestSearch(true)
      }
    }
    window.addEventListener('keydown', shortcuts)
    return () => window.removeEventListener('keydown', shortcuts)
  }, [engine.data?.roles])
  useEffect(() => {
    if (!searchRequested || !rail || (window.innerWidth < 1024 && !rail.closest('.drawer'))) return
    const field = rail.querySelector<HTMLInputElement>('input[type="search"]')!
    field.focus()
    field.select()
    requestSearch(false)
  }, [searchRequested, rail])
  useEffect(() => {
    if (!contextMenu) return
    function close(event: globalThis.MouseEvent) {
      if (!(event.target as HTMLElement).closest('[data-context-menu]')) setContextMenu(null)
    }
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape') setContextMenu(null)
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', escape)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', escape)
    }
  }, [contextMenu])
  const unauthorized = engine.httpStatus === 401 || probe.httpStatus === 401
  const status = unauthorized ? '鉴权失败' : health.error || engine.error ? '离线' : health.data && engine.data ? '在线' : '探测中'
  const connectionFailure = health.error || probe.error || (engine.httpStatus !== 404 && engine.error)
  const statusButton = (
    <button className="runtime-status row" onClick={() => navigate(4)} title={name + ' · ' + status}>
      <i className={'dot shrink-0 ' + (status === '在线' ? 'online' : '')} />
      <span className="truncate">{name}</span>
      <small>{status}</small>
    </button>
  )
  function toggleTheme() {
    document.documentElement.classList.toggle('dark', !dark)
    localStorage.setItem('hitch.theme', dark ? 'light' : 'dark')
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#ffffff' : '#141a18')
    setDark(!dark)
  }
  const theme = (
    <Button variant="ghost" size="icon" aria-label="切换主题" onClick={toggleTheme}>
      {dark ? <Sun /> : <Moon />}
    </Button>
  )
  const navigation = <>
        <div className="brand">
          <img src="/icon.svg" alt="" />
          <span className="brand-copy"><b>Hitch</b><small>Agent workspace</small></span>
          <Button className="desktop ml-auto" size="icon" variant="ghost" aria-label="收起侧栏" onClick={() => collapse(true)}><PanelLeft /></Button>
        </div>
        <div className="rail-section-label">工作区</div>
        <nav aria-label="工作空间">
          {engine.data?.roles && <button className="new-chat" onClick={newChat} aria-keyshortcuts="Control+Shift+O Meta+Shift+O">
            <SquarePen />新对话<kbd>{navigator.platform?.includes('Mac') ? '⌘ ⇧ O' : 'Ctrl ⇧ O'}</kbd>
          </button>}
          {nav.map(([title, Icon], i) => (i !== 4 && (i !== 0 || !engine.data?.roles || view !== 0) &&
            <button className="nav-item" key={title} aria-current={view === i ? 'page' : undefined} onClick={() => navigate(i)}>
              <Icon />
              {title}
              {i === 1 && !!running && <small>{running}</small>}
              {i === 2 && !!health.data?.pendingApprovals && <em>{health.data.pendingApprovals}</em>}
              {i === 3 && live && <i className="dot online" />}
            </button>
          ))}
        </nav>
        <div className="rail-section-label session-label">会话</div>
        <div ref={setRail} className="history-slot" />
        <footer>
          <div className="row"><button className="row settings-link" aria-current={view === 4 ? 'page' : undefined} onClick={() => navigate(4)}><Settings2 />设置</button>{theme}</div>
          {statusButton}
        </footer>
      </>
  const compactNavigation = <>
    <button className="compact-brand" aria-label="打开工作区导航" title="打开工作区导航" onClick={() => collapse(false)}><img src="/icon.svg" alt="" /></button>
    <nav aria-label="快速导航">
      {nav.slice(0, 4).map(([title, Icon], i) => <button key={title} aria-label={title} title={title}
        aria-current={view === i ? 'page' : undefined} onClick={() => navigate(i)}>
        <Icon />
        {i === 1 && !!running && <span className="compact-count">{running}</span>}
        {i === 2 && !!health.data?.pendingApprovals && <span className="compact-count alert">{health.data.pendingApprovals}</span>}
      </button>)}
    </nav>
    <div className="compact-spacer" />
    <button aria-label="设置" title="设置" aria-current={view === 4 ? 'page' : undefined} onClick={() => navigate(4)}><Settings2 /></button>
  </>
  const contextMenuView = contextMenu && <div className="context-menu" data-context-menu role="menu" style={{ left: contextMenu.x, top: contextMenu.y }}
    onContextMenu={event => event.stopPropagation()}>
    <button role="menuitem" onClick={() => { setContextMenu(null); newChat() }}><SquarePen />新对话<kbd>Ctrl ⇧ O</kbd></button>
    <button role="menuitem" onClick={() => { setContextMenu(null); refresh(value => value + 1) }}><RefreshCw />刷新工作区</button>
    <button role="menuitem" onClick={() => { setContextMenu(null); navigate(4) }}><Settings2 />连接与设置</button>
  </div>
  return (
    <div className={'shell' + (collapsed ? ' compact' : '')} onContextMenu={event => {
      const target = event.target as HTMLElement
      if (target.closest('input, textarea, select, [contenteditable="true"]')) return
      event.preventDefault()
      setContextMenu({
        x: Math.max(8, Math.min(event.clientX, window.innerWidth - 226)),
        y: Math.max(8, Math.min(event.clientY, window.innerHeight - 188)),
      })
    }}>
      {!drawer && (collapsed ? <aside className="rail compact-rail">{compactNavigation}</aside> : <aside className="rail">{navigation}</aside>)}
      <Sheet open={drawer} onOpenChange={setDrawer}>
        <SheetContent className="rail drawer"><SheetTitle className="sr-only">工作空间</SheetTitle>{drawer && navigation}</SheetContent>
      </Sheet>
      <main>
        <header className="bar">
          <Button className={collapsed ? '' : 'mobile'} size="icon" variant="ghost" aria-label="展开侧栏"
            onClick={() => window.matchMedia('(max-width: 1023px)').matches ? setDrawer(true) : collapse(false)}><PanelLeft /></Button>
          <div className="bar-context">
            <small className="bar-overline">HITCH WORKSPACE</small>
            <div className="bar-title" ref={setHeading} />
            {(view !== 0 || !engine.data?.roles) && <h1>{nav[view]![0]}</h1>}
          </div>
          <div className="ml-auto" />
          <div className="bar-actions">
            <span className="bar-runtime desktop"><i className={'dot shrink-0 ' + (status === '在线' ? 'online' : '')} />{status}</span>
            {(view === 0 || view === 4) && <Engine {...engine} />}
            {engine.data?.roles && <Button className="desktop" size="icon" variant="ghost" aria-label="新对话" title="新对话" onClick={newChat}><SquarePen /></Button>}
          </div>
          <Button
            className="refresh"
            size="icon"
            variant="ghost"
            aria-label="刷新"
            onClick={() => refresh((v) => v + 1)}
          >
            <RefreshCw />
          </Button>
        </header>
        <Alert>
          {view !== 4 && connectionFailure && (
            <>
              {connectionFailure} <button onClick={() => navigate(4)}>连接设置</button>
            </>
          )}
        </Alert>
        <div className="workspace">
          {engine.data?.roles ? <Studio client={client} runtime={engine.data} visible={view === 0} rail={rail} heading={heading}
            tasks={probe.data} openApprovals={openApprovals} workspaceRevision={rev}
            tasksChanged={tasksChanged}
            fresh={fresh} onSelect={() => navigate(0)} openTask={(id) => { setLinked(id); navigate(1) }}
            logs={(id) => { setTask(id); navigate(3) }} /> : <div hidden={view !== 0} className="chat-wrap">
            {engine.data || engine.httpStatus === 404 ? <Chat client={client} /> :
              <div className="welcome" role="status">
                {engine.error ? <Button variant="outline" onClick={() => refresh(v => v + 1)}><RefreshCw />重新连接</Button>
                  : '正在连接 Hitch…'}
              </div>}
          </div>}
          {view === 1 && (
            <Tasks
              key={linked}
              revision={rev + taskRevision}
              roles={engine.data?.roles?.filter(role => role.kind === 'specialist')}
              changed={tasksChanged}
              openApprovals={openApprovals}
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
              initialTask={approvalTask}
              revision={rev + taskRevision}
              changed={() => refresh((v) => v + 1)}
              key={'approvals' + client.base.origin + ':' + approvalTask}
            />
          )}
          {view === 3 && <Events client={client} initial={task} active={setLive} />}
          {view === 4 && <Settings {...{ state, save, engine, health, rev, dark }} theme={toggleTheme} />}
        </div>
      </main>
      {contextMenuView}
    </div>
  )
}
