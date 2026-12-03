import { useState } from 'react'
import { ChevronDown } from 'lucide-react'
import type { MainAgentRuntime, MainAgentRuntimeResponse } from '@hitch/shared'
import { Client, HttpError } from '../lib/client'
import { useResource } from '../lib/resource'
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '../components/ui/dialog'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/tabs'
import { Button } from '../components/ui/button'
import { Input } from '../components/ui/input'
import { Alert } from '../components/ui/alert'
import { Badge } from '../components/ui/badge'

export function Engine({client, revision}: {client: Client; revision: number}) {
  const [changes, refresh] = useState(0)
  const {data, error} = useResource<MainAgentRuntimeResponse>(client, '/api/main-agent/runtime', revision + changes)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [showKey, setShowKey] = useState(false)
  const [failure, setFailure] = useState('')
  const runtime = data?.runtime
  const provider = runtime?.driver === 'pi' ? runtime.provider : undefined
  const label = !data ? '引擎加载中…' : !data.available || !runtime ? 'Unconfigured' : runtime.driver === 'acp'
    ? 'ACP · ' + runtime.cliPreset : 'Pi · ' + (provider?.model ?? runtime.modelProfile ?? 'default')
  async function submit(target: MainAgentRuntime) {
    if (busy) return
    setBusy(true)
    setFailure('')
    try {
      await client.request<MainAgentRuntimeResponse>('/api/main-agent/runtime', target)
      refresh(n => n + 1)
      setOpen(false)
    } catch (err) {
      setFailure(err instanceof HttpError && err.status === 409 ? '无法切换：主 Agent 正在运行或存在待审批操作，请等待当前回合结束或处理审批后重试。' :
        err instanceof HttpError && err.status === 400 ? '参数非法：' + err.message : String(err))
    } finally { setBusy(false) }
  }
  return <Dialog open={open} onOpenChange={value => {setOpen(value); setShowKey(false); setFailure('')}}>
    <DialogTrigger asChild><Button variant="outline" aria-label="切换主 Agent 引擎" aria-haspopup="dialog">
      <i className={'dot ' + (data?.running ? 'text-amber-500' : data?.available ? 'online' : 'paused')} /><span className="max-w-[180px] truncate sm:max-w-[260px]">{label}</span>
      {busy ? '切换中…' : data?.running && '运行中'}<ChevronDown />
    </Button></DialogTrigger>
    <DialogContent><DialogTitle>主 Agent 引擎</DialogTitle>
      <p>{label}{provider && ` · ${provider.provider} · ${provider.api} · ${provider.baseUrl} · Key: ${provider.hasApiKey ? '已配置' : '未配置'}`}</p>
      <Alert variant="warning">{data?.running && '主 Agent 正在运行或存在待审批操作，完成后方可切换'}</Alert><Alert>{failure || error}</Alert>
      <Tabs defaultValue="acp" onValueChange={() => {setShowKey(false); setFailure('')}}><TabsList><TabsTrigger value="acp">ACP 预设</TabsTrigger><TabsTrigger value="pi">Pi 代理商核心</TabsTrigger></TabsList>
        <TabsContent value="acp"><div className="row wrap">{data?.presets?.map(cliPreset => {
          const active = runtime?.driver === 'acp' && runtime.cliPreset === cliPreset
          return <Button key={cliPreset} variant="outline" disabled={busy} aria-pressed={active} onClick={() => void submit({driver: 'acp', cliPreset})}>
            {cliPreset}{active && <Badge>当前</Badge>}</Button>
        })}</div></TabsContent>
        <TabsContent value="pi"><form className="stack" onSubmit={e => {
          e.preventDefault()
          const fields = new FormData(e.currentTarget)
          const model = String(fields.get('model')).trim()
          const baseUrl = String(fields.get('baseUrl')).trim()
          const api = data?.providerApis.find(value => value === fields.get('api'))
          if (!api || !model || !/^https?:\/\/[^/@?#\\\s]+(?:\/[^?#\\\s]*)?$/i.test(baseUrl) || !URL.canParse(baseUrl)) {
            setFailure('参数非法，请检查模型、API 和 Base URL')
            return
          }
          const apiKey = String(fields.get('apiKey')).trim()
          void submit({driver: 'pi', provider: {api, model, baseUrl, provider: String(fields.get('provider')).trim() || 'custom',
            ...(apiKey && {apiKey})}})
        }}>
          <label>API 协议<select name="api" defaultValue={provider?.api ?? 'openai-completions'}>{data?.providerApis?.map(api => <option key={api}>{api}</option>)}</select></label>
          <label>模型 ID<Input required name="model" defaultValue={provider?.model} /></label>
          <label>接口地址 (Base URL)<Input required name="baseUrl" defaultValue={provider?.baseUrl} placeholder="https://api.example.com/v1" /></label>
          <small>仅支持 HTTP(S)，地址不能包含查询参数或片段。</small>
          <label>API Key（可选）<Input name="apiKey" type={showKey ? "text" : "password"} autoComplete="off" placeholder={provider?.hasApiKey ? '已配置，留空不提交密钥' : 'secret://name'} /></label>
          <Button type="button" variant="ghost" onClick={() => setShowKey(!showKey)}>{showKey ? '隐藏密钥' : '显示密钥'}</Button>
          <label>Provider（可选）<Input name="provider" defaultValue={provider?.provider} placeholder="custom" /></label>
          <Button disabled={busy} type="submit">{busy ? '切换中…' : '切换至 Pi'}</Button>
        </form></TabsContent>
      </Tabs>
    </DialogContent>
  </Dialog>
}
