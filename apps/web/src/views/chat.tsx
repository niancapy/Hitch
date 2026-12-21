import { useEffect, useRef, useState } from 'react'
import { ArrowUp, ArrowUpRight, LoaderCircle, Trash2 } from 'lucide-react'
import { Client, HttpError } from '../lib/client'
import { connectionError } from '../lib/runtimes'
import { Button } from '../components/ui/button'
import { Textarea } from '../components/ui/textarea'
import { Alert } from '../components/ui/alert'

const userMessage = 'bg-muted/60 ml-auto my-2 w-fit max-w-[86%] rounded-md px-3 py-2'
type Message = { role: string; text: string; time: number; errorMessage?: string }
export function Chat({ client }: { client: Client }) {
  const [draft, setDraft] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const [messages, setMessages] = useState<Message[]>([])
  const end = useRef<HTMLDivElement>(null)
  useEffect(() => {
    end.current?.scrollIntoView?.({ block: 'nearest' })
  }, [messages, busy])
  async function send() {
    const text = draft.trim()
    if (!text || busy) return
    setBusy(true)
    setError('')
    const user = { role: '你', text, time: Date.now() }
    try {
      const reply = await client.request<{ text: string; errorMessage?: string }>(
        '/api/main-agent/prompt',
        { text },
        AbortSignal.timeout(1200000),
      )
      setMessages((prev) => [...prev, user, { role: 'Hitch', time: Date.now(), ...reply }])
      setDraft('')
    } catch (e) {
      setError(
        e instanceof HttpError && e.status === 409
          ? '主 Agent 正在处理上一条指令，请稍后重试'
          : connectionError(e, client),
      )
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="chat max-w-[860px]">
      <div className="transcript text-sm [&_p]:max-w-[72ch]" aria-live="polite">
        {!messages.length && !busy && (
          <div className="wb-empty min-h-full">
            <h1 className="text-base text-foreground">今天想处理什么？</h1>
            <div className="row wrap mt-2 justify-center">
              {['整理今天的任务', '查看待审批事项', '总结最近的运行'].map((s) => (
                <Button key={s} size="sm" variant="outline" onClick={() => setDraft(s)}>
                  {s}
                  <ArrowUpRight />
                </Button>
              ))}
            </div>
          </div>
        )}
        {messages.map((m, i) => (
          <article key={i} className={m.role === '你' ? userMessage : undefined}>
            <small>
              {m.role} · <time>{new Date(m.time).toLocaleTimeString()}</time>
            </small>
            <p>{m.text}</p>
            <Alert>{m.errorMessage}</Alert>
          </article>
        ))}
        {busy && (
          <article>
            <div className={userMessage}>
              <small>你</small>
              <p>{draft}</p>
            </div>
            <small>Hitch 思考中…</small>
          </article>
        )}
        <div ref={end} />
      </div>
      <div className="composer shrink-0 p-2">
        <Alert>
          {error && (
            <>
              {error} <button onClick={send}>重试</button>
            </>
          )}
        </Alert>
        <Textarea
          borderless
          className="block min-h-10 max-lg:text-base"
          aria-label="消息"
          placeholder="给 Hitch 发消息…"
          readOnly={busy}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (
              e.key === 'Enter' &&
              !e.shiftKey &&
              !e.nativeEvent.isComposing &&
              e.nativeEvent.keyCode !== 229
            ) {
              e.preventDefault()
              void send()
            }
          }}
        />
        <div className="row text-muted-foreground">
          <small className="desktop">Enter 发送 · Shift+Enter 换行</small>
          <Button
            variant="ghost"
            size="icon"
            aria-label="清空本地记录"
            disabled={busy}
            onClick={() => setMessages([])}
          >
            <Trash2 />
          </Button>
          <Button
            size="icon"
            className="ml-auto"
            aria-label="发送"
            disabled={busy || !draft.trim()}
            onClick={send}
          >
            {busy ? <LoaderCircle className="animate-spin" /> : <ArrowUp />}
          </Button>
        </div>
      </div>
    </section>
  )
}
