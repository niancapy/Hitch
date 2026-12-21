import { useEffect, useRef, useState } from 'react'
import { ChevronDown, Eye, EyeOff, RefreshCw } from 'lucide-react'
import { MainAgentRuntimeSchema, type MainAgentRuntime, type AcpDetectRequest } from '@hitch/shared'
import { useResource } from '../lib/resource'
import { Client } from '../lib/client'
import { connectionError, engineLabel, modes, parseRuntime, runtimePath } from '../lib/runtimes'
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '../components/ui/dialog'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/tabs'
import { Button } from '../components/ui/button'
import { Input } from '../components/ui/input'
import { Alert } from '../components/ui/alert'
import { Badge } from '../components/ui/badge'
import { Card } from '../components/ui/card'
import './ops.css'

export function useEngine(client: Client, revision: number, changed: () => void) {
  const resource = useResource(client, runtimePath, revision, parseRuntime, true)
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState({ failure: '', notice: '' })
  const pending = useRef<AbortController | null>(null)
  useEffect(() => () => pending.current?.abort(), [client])
  async function submit(body: MainAgentRuntime | Required<AcpDetectRequest>) {
    const detect = 'autoConnect' in body
    const controller = new AbortController()
    pending.current = controller
    setBusy(true)
    setFeedback({ failure: '', notice: '' })
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(client.timeout)])
      const updated = parseRuntime(
        await client.request(runtimePath + (detect ? '/detect' : ''), body, signal),
      )
      controller.signal.throwIfAborted()
      let notice = '已切换至 ' + engineLabel(updated)
      if (detect)
        notice = updated.detectedPresets?.some((p) => p.available)
          ? '探测完成 · ' + engineLabel(updated)
          : '探测完成，未找到可用预设'
      setFeedback({ failure: '', notice })
      changed()
      return true
    } catch (e) {
      if (!controller.signal.aborted) setFeedback({ failure: connectionError(e, client), notice: '' })
      return false
    } finally {
      if (pending.current === controller) setBusy(false)
    }
  }
  return { ...resource, client, changed, busy, submit, ...feedback }
}
export type EngineProps = ReturnType<typeof useEngine>
export function Engine(props: EngineProps) {
  const [open, setOpen] = useState(false)
  const name = props.data ? (props.data.available ? engineLabel(props.data) : '配置引擎') :
    props.error ? '引擎离线' : '引擎加载中…'
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button className="min-w-0 shrink engine" variant="outline" title={name} aria-label="切换主 Agent 引擎">
          <i className={'dot shrink-0 ' + (props.data?.available ? 'online' : '')} />
          <span className="truncate max-sm:hidden">{name}</span>
          <span className="truncate sm:hidden">{name.replace(/^(ACP|Pi) · /, '')}</span>
          {props.busy ? '切换中…' : props.data?.running && <span className="max-sm:hidden">运行中</span>}
          <ChevronDown />
        </Button>
      </DialogTrigger>
      <DialogContent className="w-[min(560px,94vw)]">
        <DialogTitle>切换主 Agent 引擎</DialogTitle>
        <EnginePanel {...props} onSwitch={() => setOpen(false)} />
      </DialogContent>
    </Dialog>
  )
}
export function EnginePanel({
  data,
  error,
  submit,
  busy,
  failure,
  notice,
  onSwitch,
}: EngineProps & { onSwitch?: () => void }) {
  const [validation, setValidation] = useState('')
  const [showKey, setShowKey] = useState(false)
  const runtime = data?.runtime
  const provider = runtime?.driver === 'pi' ? runtime.provider : undefined
  async function switchTo(target: MainAgentRuntime) {
    setValidation('')
    if (await submit(target)) onSwitch?.()
  }
  return (
    <div className="ops-engine stack">
      {data && (
        <div className="row wrap">
          <i className={'dot ' + (data.available && !error ? 'online' : 'offline')} />
          <strong>{engineLabel(data)}</strong>
          {data.autoConfigured && <Badge>自动配置</Badge>}
          {provider && (
            <small className="basis-full">
              {provider.provider} · {provider.api} · {provider.baseUrl} · Key:{' '}
              {provider.hasApiKey ? '已配置' : '未配置'}
            </small>
          )}
        </div>
      )}
      <Alert variant="warning">{data?.running && '主 Agent 正在运行，完成后方可切换'}</Alert>
      <Alert>{validation || failure || error}</Alert>
      {notice && <p className="text-xs text-done" role="status">{notice}</p>}
      <Tabs
        defaultValue="acp"
        onValueChange={() => {
          setValidation('')
          setShowKey(false)
        }}
      >
        <TabsList aria-label="引擎类型">
          <TabsTrigger value="acp">ACP 预设</TabsTrigger>
          <TabsTrigger value="pi">Pi 代理商核心</TabsTrigger>
        </TabsList>
        <TabsContent value="acp" className="stack gap-2">
          <div className="row wrap">
            <Button variant="outline" disabled={busy} onClick={() => void submit({ autoConnect: false })}>
              <RefreshCw />重新探测 ACP
            </Button>
            <Button disabled={busy} onClick={() => void submit({ autoConnect: true })}>
              自动连接首选 ACP
            </Button>
          </div>
          {data?.detectedPresets?.map((p) => {
            const active = runtime?.driver === 'acp' && runtime.cliPreset === p.preset
            return (
              <Card key={p.preset} aria-label={p.preset} data-active={active}
                className="grid gap-1 py-2 data-[active=true]:border-primary/40 data-[active=true]:bg-primary/5">
                <div className="row wrap">
                  <strong>{p.preset}</strong>
                  <Badge tone={p.available ? 'online' : 'paused'}>{modes[p.mode]}</Badge>
                  {active && <Badge variant="secondary">当前连接</Badge>}
                  <Button
                    variant="outline"
                    size="sm"
                    className="ml-auto"
                    disabled={busy || !p.available || active}
                    onClick={() => void switchTo({ driver: 'acp', cliPreset: p.preset })}
                  >
                    连接
                  </Button>
                </div>
                <code>{[p.command, ...p.args].join(' ')}</code>
                <small>
                  {p.resolvedPath ?? '未检测到可执行文件'} ·{' '}
                  {p.source === 'env_override' ? '环境变量覆写' : '默认'}
                </small>
                {p.reason && <small className="text-warning">{p.reason}</small>}
              </Card>
            )
          })}
          {data && !data.detectedPresets?.length && <p>暂无探测结果，请重新探测 ACP。</p>}
        </TabsContent>
        <TabsContent value="pi">
          {data && (
            <form
              key={JSON.stringify(provider)}
              className="grid gap-3 sm:grid-cols-2"
              onSubmit={(e) => {
                e.preventDefault()
                const fields = Object.fromEntries(
                  Array.from(new FormData(e.currentTarget), ([k, v]) => [k, String(v).trim()]),
                )
                const result = MainAgentRuntimeSchema.safeParse({
                  driver: 'pi',
                  provider: {
                    ...fields,
                    provider: fields.provider || 'custom',
                    apiKey: fields.apiKey || undefined,
                  },
                })
                if (!result.success) {
                  setValidation(
                    '参数非法，请检查 ' + result.error.issues.map((i) => i.path.at(-1)).join('、'),
                  )
                  return
                }
                void switchTo(result.data)
              }}
            >
              <label>
                API 协议
                <select name="api" defaultValue={provider?.api ?? 'openai-completions'}>
                  {data.providerApis.map((api) => (
                    <option key={api}>{api}</option>
                  ))}
                </select>
              </label>
              <label>
                模型 ID
                <Input required name="model" defaultValue={provider?.model} />
              </label>
              <label className="sm:col-span-2">
                接口地址 (Base URL)
                <Input
                  required
                  name="baseUrl"
                  defaultValue={provider?.baseUrl}
                  placeholder="https://api.example.com/v1"
                />
              </label>
              <div className="relative">
                <label>
                  API Key（可选）
                  <Input
                    className="pr-11"
                    name="apiKey"
                    type={showKey ? 'text' : 'password'}
                    autoComplete="off"
                    placeholder={provider?.hasApiKey ? '已配置' : 'secret://name'}
                  />
                </label>
                <Button size="icon" variant="ghost" className="absolute right-0 bottom-0"
                  aria-label={showKey ? '隐藏密钥' : '显示密钥'} onClick={() => setShowKey(!showKey)}>
                  {showKey ? <EyeOff /> : <Eye />}
                </Button>
              </div>
              <label>
                Provider（可选）
                <Input name="provider" defaultValue={provider?.provider} placeholder="custom" />
              </label>
              <Button className="justify-self-end sm:col-span-2" disabled={busy} type="submit">
                切换至 Pi
              </Button>
            </form>
          )}
        </TabsContent>
      </Tabs>
    </div>
  )
}
