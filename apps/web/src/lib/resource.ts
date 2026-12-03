import { useEffect, useState } from 'react'
import type { Client } from './client'

export function useResource<T>(client: Client, path: string | null, revision = 0) {
  const [state, set] = useState<{ data?: T; error?: string }>({})
  useEffect(() => {
    const ctrl = new AbortController()
    set({})
    if (path)
      client
        .request<T>(path, undefined, AbortSignal.any([ctrl.signal, AbortSignal.timeout(30000)]))
        .then((data) => {
          if (!ctrl.signal.aborted) set({ data })
        })
        .catch((error) => {
          if (!ctrl.signal.aborted) set({ error: String(error) })
        })
    return () => ctrl.abort()
  }, [client, path, revision])
  return state
}
