#!/usr/bin/env node
import { createInterface } from 'node:readline/promises'
import { Agent } from '@earendil-works/pi-agent-core'
import type { Model } from '@earendil-works/pi-ai'
import { streamSimple } from '@earendil-works/pi-ai/api/openai-completions'
import { ACP_PRESETS } from './acp-driver.js'
import { createTools, missing, readMemory } from './tools.js'

const help = 'Usage: hitch [--help]\nCommands: /exit, /reset, /preset <claude-code|codex|dsh>'

function preset(name: string) {
  if (!Object.hasOwn(ACP_PRESETS, name)) throw new Error('Unknown ACP preset: ' + name)
  return ACP_PRESETS[name as keyof typeof ACP_PRESETS]
}

async function main() {
  if (process.argv.includes('--help')) { console.log(help); return }
  const env = process.env
  const id = env.HITCH_MODEL_ID
  const baseUrl = env.HITCH_MODEL_BASE_URL
  const apiKey = env.HITCH_MODEL_API_KEY
  if (!id || !baseUrl || !apiKey) throw new Error('Set HITCH_MODEL_ID, HITCH_MODEL_BASE_URL and HITCH_MODEL_API_KEY')
  const model: Model<'openai-completions'> = {
    id, name: id, api: 'openai-completions', provider: 'magpie', baseUrl,
    reasoning: false, input: ['text'], contextWindow: 32768, maxTokens: 4096,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  }
  const vaultDir = env.HITCH_VAULT_DIR ?? './vault'
  let systemPrompt = 'You are Hitch, a personal assistant. Use the seed tools for memory and coding tasks.'
  try {
    systemPrompt += '\n\n' + await readMemory(vaultDir, 'profile.md')
  } catch (error) {
    if (!missing(error)) throw error
  }
  let selected = preset(env.HITCH_DEFAULT_ACP_PRESET ?? 'claude-code')
  const terminal = createInterface({ input: process.stdin, output: process.stdout })
  // readline routes a line to its active question, otherwise to the command iterator.
  const lines = terminal[Symbol.asyncIterator]()
  const closed = new AbortController()
  terminal.once('close', () => closed.abort())
  let permissionQueue = Promise.resolve<string | null>(null)
  const agent = new Agent({
    streamFn: (_model, context, options) => streamSimple(model, context, options),
    getApiKey: () => apiKey, toolExecution: 'sequential',
    initialState: { model, systemPrompt, tools: [...createTools({
      repoRoot: process.cwd(), vaultDir, preset: () => selected,
      onPermission({ toolCall, options }, dispatchSignal) {
        const ask = async () => {
          const allow = options.find(option => option.kind === 'allow_once')
          const deny = options.find(option => option.kind === 'reject_once')
          const signal = AbortSignal.any([dispatchSignal, closed.signal])
          if (!allow || signal.aborted) return null
          try {
            const answer = await terminal.question('\n' + JSON.stringify(toolCall) + ' Allow once? [y/n] ', { signal })
            return answer.trim().toLowerCase() === 'y' ? allow.optionId : deny?.optionId ?? null
          } catch (error) {
            if (signal.aborted) return null
            throw error
          }
        }
        permissionQueue = permissionQueue.then(ask, ask)
        return permissionQueue
      },
    })] },
  })
  const unsubscribe = agent.subscribe(event => {
    if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
      process.stdout.write(event.assistantMessageEvent.delta)
    }
    if (event.type === 'tool_execution_update') {
      for (const chunk of event.partialResult.content) {
        if (chunk.type === 'text') process.stdout.write(chunk.text)
      }
    }
  })
  try {
    while (true) {
      process.stdout.write('hitch> ')
      const line = await lines.next()
      if (line.done) break
      const input = line.value.trim()
      if (input === '/exit') break
      if (!input) continue
      if (input === '/reset') { agent.reset(); continue }
      if (/^\/preset(?:\s|$)/.test(input)) {
        const name = input.slice(7).trim()
        if (Object.hasOwn(ACP_PRESETS, name)) selected = preset(name)
        else console.error('Usage: /preset <claude-code|codex|dsh>')
        continue
      }
      await agent.prompt(input)
      if (agent.state.errorMessage) console.error(agent.state.errorMessage)
      process.stdout.write('\n')
    }
  } finally {
    unsubscribe()
    terminal.close()
  }
}

await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
