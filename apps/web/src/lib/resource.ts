import { useEffect, useState } from 'react'
import type { Client } from './client'
import { connectionError } from './runtimes'

export function useResource<T>(
  client: Client,
  path: string | null,
  revision = 0,
  parse?: (value: unknown) => T,
  retainOnRefresh = false,
) {
  const [state, set] = useState<{ data?: T; error?: string }>({})
  useEffect(() => set({}), [client, path, retainOnRefresh ? 0 : revision])
  useEffect(() => {
    const ctrl = new AbortController()
    if (path)
      client
        .request<T>(path, undefined, AbortSignal.any([ctrl.signal, AbortSignal.timeout(client.timeout)]))
        .then((data) => {
          if (!ctrl.signal.aborted) set({ data: parse ? parse(data) : data })
        })
        .catch((error) => {
          if (!ctrl.signal.aborted) set(previous => ({ ...previous, error: connectionError(error, client) }))
        })
    return () => ctrl.abort()
  }, [client, path, revision, parse])
  return state
}
