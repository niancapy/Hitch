import { useEffect, useState } from 'react'
import type { Client } from './client'
import { connectionError } from './runtimes'

export function useResource<T>(
  client: Client,
  path: string | null,
  revision = 0,
  parse?: (value: unknown) => T,
) {
  const [state, set] = useState<{ data?: T; error?: string }>({})
  useEffect(() => {
    const ctrl = new AbortController()
    set({})
    if (path)
      client
        .request<T>(path, undefined, AbortSignal.any([ctrl.signal, AbortSignal.timeout(client.timeout)]))
        .then((data) => {
          if (!ctrl.signal.aborted) set({ data: parse ? parse(data) : data })
        })
        .catch((error) => {
          if (!ctrl.signal.aborted) set({ error: connectionError(error, client) })
        })
    return () => ctrl.abort()
  }, [client, path, revision, parse])
  return state
}
