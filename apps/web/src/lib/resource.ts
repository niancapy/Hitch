import { useEffect, useState } from 'react'
import { type Client, HttpError } from './client'
import { connectionError, isNetworkError } from './runtimes'

export type Resource<T> = { data?: T; error?: string; httpStatus?: number }

export function useResource<T>(
  client: Client,
  path: string | null,
  revision = 0,
  parse?: (value: unknown) => T,
  retainOnRefresh = false,
) {
  const [state, set] = useState<Resource<T>>({})
  useEffect(() => set({}), [client, path, retainOnRefresh ? 0 : revision])
  useEffect(() => {
    if (!path) return
    const ctrl = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    let failures = 0
    const load = async () => {
      const signal = AbortSignal.any([ctrl.signal, AbortSignal.timeout(client.timeout)])
      let data: T
      try {
        data = await client.request<T>(path, undefined, signal)
      } catch (error) {
        if (ctrl.signal.aborted) return
        const cause: unknown = signal.aborted ? signal.reason : error
        set(previous => ({
          data: previous.data,
          error: connectionError(cause, client),
          httpStatus: cause instanceof HttpError ? cause.status : undefined,
        }))
        if (isNetworkError(cause)) {
          timer = setTimeout(load, [1000, 2000, 5000][Math.min(failures++, 2)])
        }
        return
      }
      if (ctrl.signal.aborted) return
      try {
        set({ data: parse ? parse(data) : data })
      } catch (error) {
        set(previous => ({ data: previous.data, error: String(error) }))
      }
    }
    void load()
    return () => {
      ctrl.abort()
      clearTimeout(timer)
    }
  }, [client, path, revision, parse])
  return state
}
