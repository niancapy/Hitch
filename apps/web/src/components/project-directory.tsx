import { useEffect, useRef } from 'react'
import { Folder } from 'lucide-react'
import type { Client } from '../lib/client'
import { Button } from './ui/button'
import { Input } from './ui/input'

type DesktopWindow = Window & {
  chrome?: { webview?: EventTarget & { postMessage(message: string): void } }
}

export function ProjectDirectory({ client, directory = '', list, placeholder }: {
  client: Client; directory?: string; list?: string; placeholder?: string
}) {
  const input = useRef<HTMLInputElement>(null)
  const desktop = client.base.href === location.origin + '/' && (window as DesktopWindow).chrome?.webview
  useEffect(() => {
    if (!desktop) return
    function picked(event: Event) {
      if ('data' in event && typeof event.data === 'string') input.current!.value = event.data
    }
    desktop.addEventListener('message', picked)
    return () => desktop.removeEventListener('message', picked)
  }, [desktop])
  return <div className="flex items-end gap-2">
    <label className="min-w-0 flex-1">项目目录
      <Input ref={input} name="cwd" list={list} defaultValue={directory} placeholder={placeholder ?? '输入绝对路径，留空使用默认目录'} />
    </label>
    {desktop && <Button variant="outline" onClick={() => desktop.postMessage('pickFolder')}><Folder />浏览</Button>}
  </div>
}
