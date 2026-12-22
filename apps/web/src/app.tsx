import { useEffect, useMemo, useState } from 'react'
import type { Task } from '@hitch/shared'
import { Activity, ListTodo, MessageSquare, Moon, RefreshCw, Settings2, ShieldCheck, Sun, PanelLeft, Plus } from 'lucide-react'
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
import { isSshWorkspace, loadRuntimes, saveRuntimes, tokenFor, type Runtimes } from './lib/runtimes'
import { Sheet, SheetContent, SheetTitle } from './components/ui/sheet'

const modifier = navigator.platform?.includes('Mac') ? '⌘' : 'Ctrl'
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
  const [mobile, setMobile] = useState(window.innerWidth < 1024)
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
    function resize() {
      const narrow = window.innerWidth < 1024
      setMobile(narrow)
      if (!narrow) setDrawer(false)
    }
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [])
  useEffect(() => {
    const theme = dark ? 'dark' : 'light'
    document.documentElement.classList.toggle('dark', dark)
    document.documentElement.style.removeProperty('background-color')
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#27292C' : '#FFFFFF')
    if (isSshWorkspace()) return
    const host = window as Window & { chrome?: { webview?: { postMessage(message: { type: string; theme: string }): void } } }
    try {
      host.chrome?.webview?.postMessage?.({ type: 'hitch:theme', theme })
    } catch (error) {
      console.warn('无法同步桌面主题', error)
    }
  }, [dark])
  useEffect(() => {
    function shortcuts(event: KeyboardEvent) {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.isComposing || document.querySelector('[role="dialog"]')) return
      if (!event.shiftKey && /^[1-5]$/.test(event.key)) {
        event.preventDefault()
        navigate(Number(event.key) - 1)
      } else if (event.shiftKey && event.key.toLowerCase() === 'o') {
        event.preventDefault()
        newChat()
      } else if (engine.data?.roles && !event.shiftKey && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        if (mobile) setDrawer(true)
        else collapse(false)
        requestSearch(true)
      }
    }
    window.addEventListener('keydown', shortcuts)
    return () => window.removeEventListener('keydown', shortcuts)
  }, [engine.data?.roles, mobile])
  useEffect(() => {
    if (!searchRequested || !rail || (mobile && !drawer)) return
    const field = rail.querySelector<HTMLInputElement>('input[type="search"]')!
    field.focus()
    field.select()
    requestSearch(false)
  }, [searchRequested, rail, mobile, drawer])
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
  function toggleTheme() {
    localStorage.setItem('hitch.theme', dark ? 'light' : 'dark')
    setDark(!dark)
  }
  const connected = status === '在线'
  const dot = 'dot ' + (connected ? 'online' : status === '探测中' ? '' : 'offline')
  const hasSidebar = !!engine.data?.roles
  const navigation = (
    <nav className="app-rail" aria-label="工作空间">
      <div className="app-mark">
        <svg role="img" aria-label="Hitch" width="32" height="32" viewBox="0 0 512 512" fill="var(--primary)">
          <use href="/icon.svg#mark" />
        </svg>
      </div>
      {hasSidebar && <button className="new-chat" onClick={newChat} aria-label="新对话"
        title={`新对话 (${modifier}+Shift+O)`} aria-keyshortcuts="Control+Shift+O Meta+Shift+O"><Plus /></button>}
      {nav.map(([title, Icon], i) => {
        const count = i === 1 ? running : i === 2 ? health.data?.pendingApprovals : 0
        return <div key={title} className={i === 4 ? 'rail-footer' : undefined}>
          {i === 4 && <>
            <button aria-label="切换主题" title={dark ? '切换为亮色' : '切换为暗色'} onClick={toggleTheme}>
              {dark ? <Sun /> : <Moon />}
            </button>
            <i className={dot} title={name + ' · ' + status} />
          </>}
          <button aria-label={title} title={`${title} (${modifier}+${i + 1})`}
            aria-keyshortcuts={`Control+${i + 1} Meta+${i + 1}`}
            aria-current={view === i ? 'page' : undefined} onClick={() => navigate(i)}>
            <Icon />
            {!!count && <span className="rail-count" title={String(count)}>{count > 99 ? '99+' : count}</span>}
            {i === 3 && live && <i className="dot online" />}
          </button>
        </div>
      })}
    </nav>
  )
  const sidebar = hasSidebar && <div className="history-slot" ref={setRail} />
  const contextMenuView = contextMenu && <div className="context-menu" data-context-menu role="menu" style={{ left: contextMenu.x, top: contextMenu.y }}
    onContextMenu={event => event.stopPropagation()}>
    <button role="menuitem" onClick={() => { setContextMenu(null); newChat() }}><Plus />新对话<kbd>{modifier} ⇧ O</kbd></button>
    <button role="menuitem" onClick={() => { setContextMenu(null); refresh(value => value + 1) }}><RefreshCw />刷新工作区</button>
    <button role="menuitem" onClick={() => { setContextMenu(null); navigate(4) }}><Settings2 />连接与设置</button>
  </div>
  return (
    <div className={'shell' + (collapsed || !hasSidebar ? ' compact' : '')} onContextMenu={event => {
      const target = event.target as HTMLElement
      if (target.closest('[role="dialog"], input, textarea, select, [contenteditable="true"]')) return
      event.preventDefault()
      setContextMenu({
        x: Math.max(8, Math.min(event.clientX, window.innerWidth - 226)),
        y: Math.max(8, Math.min(event.clientY, window.innerHeight - 188)),
      })
    }}>
      {!mobile && <>{navigation}{sidebar}</>}
      <Sheet open={drawer} onOpenChange={setDrawer}>
        <SheetContent className="drawer" side="left" onPointerDownOutside={event => {
          // Studio portals its session menu to the body, outside the drawer.
          if (event.target instanceof Element && event.target.closest('[data-context-menu]')) event.preventDefault()
        }}>
          <SheetTitle className="sr-only">工作空间</SheetTitle>
          {drawer && <>{navigation}{sidebar}</>}
        </SheetContent>
      </Sheet>
      <main>
        <header className="bar">
          {(mobile || hasSidebar) && <Button size="icon" variant="ghost"
            aria-label={mobile ? '打开工作区导航' : collapsed ? '展开侧栏' : '收起侧栏'}
            aria-expanded={mobile ? drawer : !collapsed}
            onClick={() => mobile ? setDrawer(true) : collapse(!collapsed)}><PanelLeft /></Button>}
          <div className="bar-title" ref={setHeading} />
          {(view !== 0 || !hasSidebar) && <h1 className="truncate">{nav[view]![0]}</h1>}
          <button className="runtime-status" onClick={() => navigate(4)} title={name + ' · ' + status}>
            <i className={dot} />{status}
          </button>
          {(view === 0 || view === 4) && <Engine {...engine} />}
          <Button size="icon" variant="ghost" aria-label="刷新" title="刷新工作区" onClick={() => refresh(v => v + 1)}>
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
