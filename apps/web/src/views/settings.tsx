import { useMemo, useState } from 'react'
import type { MainAgentRuntimeResponse } from '@hitch/shared'
import { Moon, Plus, RefreshCw, Server, Sun } from 'lucide-react'
import { Client } from '../lib/client'
import { type Resource, useResource } from '../lib/resource'
import {
  engineLabel,
  isSshWorkspace,
  local,
  modes,
  originOf,
  parseRuntime,
  runtimePath,
  storeToken,
  tokenFor,
  type Profile,
  type Runtimes,
} from '../lib/runtimes'
import { label } from '../lib/format'
import { EnginePanel, type EngineProps } from './engine'
import { Button } from '../components/ui/button'
import { Input } from '../components/ui/input'
import { Alert } from '../components/ui/alert'
import { Badge } from '../components/ui/badge'
import { Dialog, DialogContent, DialogTitle } from '../components/ui/dialog'
import { Tabs, TabsList, TabsContent, TabsTrigger } from '../components/ui/tabs'

type NodeInfo = { id: string; status: string; activeRuns: number; maxConcurrency: number; tags: string[] }
export interface Health {
  mode: string
  pid: number
  port: number
  uptimeMs: number
  pendingApprovals: number
  scheduler: { active: number; maxConcurrent: number; queued: number }
}
function ProfileForm({
  profile,
  save,
  clear,
}: {
  profile: Profile
  save: (p: Profile) => void
  clear: () => void
}) {
  const [name, setName] = useState(profile.name)
  const [url, setUrl] = useState(profile.url)
  const [token, setToken] = useState(profile.id ? tokenFor(profile.url) : '')
  const [editedToken, editToken] = useState(false)
  const [failure, setFailure] = useState('')
  const origin = url.trim() || profile.id === local.id ? originOf(url.trim()) : null
  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault()
        if (!name.trim()) {
          setFailure('请输入运行时名称')
          return
        }
        if (!origin) {
          setFailure('请输入有效的 HTTP(S) 地址或同源路径前缀，不含凭据、查询或片段')
          return
        }
        if (editedToken) storeToken(origin, token.trim())
        save({
          id: profile.id || Array.from(crypto.getRandomValues(new Uint32Array(3))).join('-'),
          name: name.trim(),
          url: url.trim(),
        })
      }}
    >
      <label>
        运行时名称
        <Input value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <label>
        Daemon Base URL
        <Input
          value={url}
          disabled={profile.id === local.id}
          placeholder={profile.id === local.id ? '同源' : 'https://daemon.example.com'}
          onChange={(e) => {
            if (origin !== originOf(e.target.value.trim())) {
              setToken('')
              editToken(false)
            }
            setUrl(e.target.value)
          }}
        />
      </label>
      <label>
        Bearer Token（可选）
        <Input
          type="password"
          autoComplete="off"
          disabled={!origin}
          value={token}
          onChange={(e) => {
            setToken(e.target.value)
            editToken(true)
          }}
        />
      </label>
      <small>{isSshWorkspace() ? '令牌仅用于当前 SSH 目标，关闭窗口后清除。' : '凭据按目标 origin 保存。同一 origin 下的运行时共享凭据。'}</small>
      <Alert>{failure}</Alert>
      <div className="row">
        <Button type="submit">保存运行时</Button>
        <Button
          variant="ghost"
          disabled={!origin}
          onClick={() => {
            storeToken(origin!, '')
            setToken('')
            editToken(false)
            clear()
          }}
        >
          清除凭据
        </Button>
      </div>
    </form>
  )
}
function RuntimeCard({
  profile,
  active,
  health,
  runtime,
  edit,
  activate,
  remove,
}: {
  profile: Profile
  active: boolean
  health: Resource<Health>
  runtime: Resource<MainAgentRuntimeResponse>
  edit: () => void
  activate: () => void
  remove: () => void
}) {
  const data = runtime.data
  const host = data?.hostInfo
  const engine = data?.runtime
  const authError = [health, runtime].find(probe => probe.httpStatus === 401)?.error
  const error = authError || health.error || runtime.error
  const online = !error && !!health.data && !!data
  return (
    <section aria-label={profile.name} data-active={active}
      className="grid min-w-0 gap-2 border-b px-3 py-3 data-[active=true]:bg-sidebar data-[active=true]:shadow-[inset_2px_0_var(--primary)]">
      <div className="row wrap">
        <Server className="text-muted-foreground" />
        <h3>{profile.name}</h3>
        {active && <Badge variant="secondary">当前活跃</Badge>}
        <Badge className="ml-auto" tone={online ? 'online' : error ? 'failed' : undefined}>
          {authError ? '鉴权失败' : online ? '在线' : error ? '离线' : '探测中'}
        </Badge>
        <div className="row gap-1">
          {!active && (
            <Button size="sm" onClick={activate}>
              切换
            </Button>
          )}
          <Button size="sm" variant="outline" onClick={edit}>
            编辑
          </Button>
          {profile.id !== local.id && (
            <Button size="sm" variant="ghost" onClick={remove}>
              删除
            </Button>
          )}
        </div>
      </div>
      <code className="text-muted-foreground">{profile.url || location.origin}</code>
      {host && (
        <dl className="flex flex-wrap gap-x-6 gap-y-1 [&>div]:flex [&>div]:gap-2">
          <div>
            <dt>主机</dt>
            <dd>
              {host.hostname} · {host.platform}/{host.arch}
            </dd>
          </div>
          <div>
            <dt>模式 / 端口</dt>
            <dd>
              {host.mode} · {host.port}
            </dd>
          </div>
        </dl>
      )}
      {data && (
        <div className="row wrap">
          <span>{engineLabel(data)}</span>
          {engine?.driver === 'acp' && engine.executionMode && <Badge>{modes[engine.executionMode]}</Badge>}
          {data.autoConfigured && <Badge>自动配置</Badge>}
        </div>
      )}
      <div className="row wrap empty:hidden">
        {data?.detectedPresets
          ?.filter((p) => p.available)
          .map((p) => (
            <Badge key={p.preset}>
              {p.preset} · {modes[p.mode]}
            </Badge>
          ))}
      </div>
      <Alert>{error}</Alert>
    </section>
  )
}
function InactiveCard({
  rev,
  ...props
}: Omit<React.ComponentProps<typeof RuntimeCard>, 'health' | 'runtime' | 'active'> & { rev: number }) {
  const url = props.profile.url,
    token = tokenFor(url)
  const client = useMemo(() => new Client(url, token), [url, token])
  const health = useResource<Health>(client, '/health', rev)
  const runtime = useResource(client, runtimePath, rev, parseRuntime)
  return <RuntimeCard {...props} active={false} health={health} runtime={runtime} />
}
export function Settings({
  engine,
  health,
  state,
  save,
  theme,
  dark,
  rev,
}: {
  engine: EngineProps
  health: Resource<Health>
  state: Runtimes
  save: (state: Runtimes) => void
  theme: () => void
  dark: boolean
  rev: number
}) {
  const [editing, edit] = useState<Profile | null>(null)
  const [tab, setTab] = useState('runtimes')
  const nodes = useResource<NodeInfo[]>(engine.client, tab === 'nodes' ? '/api/nodes' : null, rev)
  const h = health.data
  return (
    <div className="ops-settings">
      <Tabs value={tab} onValueChange={setTab}>
        <TabsList aria-label="设置分区" className="ops-tabs">
          <TabsTrigger value="runtimes">运行时</TabsTrigger>
          <TabsTrigger value="engine">ACP 与主 Agent</TabsTrigger>
          <TabsTrigger value="nodes">计算节点与外观</TabsTrigger>
        </TabsList>
        <TabsContent value="runtimes">
          <div className="row wrap border-b pb-2">
            <h2 className="wb-section-label mr-auto px-0">Daemon 运行时</h2>
            <Button variant="outline" onClick={engine.changed}>
              <RefreshCw />
              全部刷新
            </Button>
            {!isSshWorkspace() && <Button onClick={() => edit({ id: '', name: '', url: '' })}>
              <Plus />
              添加运行时
            </Button>}
          </div>
          {state.profiles.map((profile) => {
            const props = {
              profile,
              edit: () => edit(profile),
              activate: () => save({ ...state, active: profile.id }),
              remove: () =>
                save({
                  profiles: state.profiles.filter((p) => p.id !== profile.id),
                  active: state.active === profile.id ? local.id : state.active,
                }),
            }
            return profile.id === state.active ? (
              <RuntimeCard key={profile.id} {...props} active health={health} runtime={engine} />
            ) : (
              <InactiveCard key={profile.id} {...props} rev={rev} />
            )
          })}
        </TabsContent>
        <TabsContent value="engine">
          <h2 className="wb-section-label px-0">ACP 与主 Agent</h2>
          <EnginePanel {...engine} />
        </TabsContent>
        <TabsContent value="nodes" className="stack">
          <section>
            <h3 className="wb-section-label px-0">Daemon 健康详情</h3>
            <Alert>{health.error}</Alert>
            {h && (
              <>
                <dl className="grid-cols-2 gap-3 py-2 sm:grid-cols-4">
                  <div><dt>模式</dt><dd>{h.mode}</dd></div>
                  <div><dt>端口</dt><dd>{h.port}</dd></div>
                  <div><dt>PID</dt><dd>{h.pid}</dd></div>
                  <div><dt>运行时长</dt><dd>{Math.floor(h.uptimeMs / 1000)} s</dd></div>
                </dl>
                <dl className="mt-2 grid-cols-3 gap-0 divide-x rounded-md border bg-sidebar py-2 text-center [&_dd]:text-sm">
                  <div><dt>调度</dt><dd className="text-running">{h.scheduler.active} / {h.scheduler.maxConcurrent}</dd></div>
                  <div><dt>排队</dt><dd>{h.scheduler.queued}</dd></div>
                  <div><dt>待审批</dt><dd className="text-warning">{h.pendingApprovals}</dd></div>
                </dl>
              </>
            )}
          </section>
          <section>
            <h3 className="wb-section-label border-b px-0">计算节点</h3>
            <Alert>{nodes.error}</Alert>
            {nodes.data?.length === 0 && <small className="wb-empty">暂无计算节点</small>}
            {nodes.data?.map((n) => (
              <div key={n.id} className="row wrap border-b py-2">
                <Server className="text-muted-foreground" />
                <code>{n.id}</code>
                <Badge tone={n.status}>{label(n.status)}</Badge>
                <small>{n.tags.join(' · ')}</small>
                <code className="ml-auto">运行 {n.activeRuns} / {n.maxConcurrency}</code>
              </div>
            ))}
          </section>
          <section className="row justify-between py-1">
            <h3 className="wb-section-label px-0">外观</h3>
            <Button variant="outline" onClick={theme}>
              {dark ? <Sun /> : <Moon />}{dark ? '切换为亮色' : '切换为暗色'}
            </Button>
          </section>
        </TabsContent>
      </Tabs>
      <Dialog
        open={!!editing}
        onOpenChange={(open) => {
          if (!open) edit(null)
        }}
      >
        <DialogContent className="ops-form">
          <DialogTitle>{editing?.id ? '编辑运行时' : '添加运行时'}</DialogTitle>
          {editing && (
            <ProfileForm
              profile={editing}
              clear={() => save({ ...state })}
              save={(profile) => {
                save({
                  ...state,
                  profiles: editing.id
                    ? state.profiles.map((p) => (p.id === editing.id ? profile : p))
                    : [...state.profiles, profile],
                })
                edit(null)
              }}
            />
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}
