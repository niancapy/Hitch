// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { ProjectDirectory } from '../src/components/project-directory'
import { Client } from '../src/lib/client'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('keeps the local picker out of an SSH workspace even on the same loopback origin', () => {
  const webview = Object.assign(new EventTarget(), { postMessage: vi.fn() })
  vi.stubGlobal('chrome', { webview })
  vi.stubGlobal('__HITCH_REMOTE__', true)
  render(<ProjectDirectory client={new Client('')} />)
  expect(screen.queryByRole('button', { name: '浏览' })).toBeNull()
  const directory = screen.getByLabelText('项目目录') as HTMLInputElement
  expect(directory.placeholder).toContain('远端')
  fireEvent.change(directory, { target: { value: '/srv/project' } })
  webview.dispatchEvent(new MessageEvent('message', { data: 'C:\\local' }))
  expect(directory.value).toBe('/srv/project')
  expect(webview.postMessage).not.toHaveBeenCalled()
})

it('accepts native directory messages only while the local root is selected', () => {
  const webview = Object.assign(new EventTarget(), { postMessage: vi.fn() })
  vi.stubGlobal('chrome', { webview })
  const view = render(<ProjectDirectory client={new Client('')} />)
  fireEvent.click(screen.getByRole('button', { name: '浏览' }))
  expect(webview.postMessage).toHaveBeenCalledWith('pickFolder')
  webview.dispatchEvent(new MessageEvent('message', { data: 'C:\\local' }))
  expect(screen.getByDisplayValue('C:\\local')).toBeTruthy()
  view.rerender(<ProjectDirectory client={new Client('/other')} />)
  expect(screen.queryByRole('button', { name: '浏览' })).toBeNull()
  webview.dispatchEvent(new MessageEvent('message', { data: 'C:\\ignored' }))
  expect(screen.getByDisplayValue('C:\\local')).toBeTruthy()
})
