import { cleanup } from '@testing-library/react'
import { afterEach, vi } from 'vitest'

afterEach(() => {
  cleanup()
  localStorage.clear()
  sessionStorage.clear()
  document.documentElement.removeAttribute('lang')
  document.documentElement.removeAttribute('data-theme')
  document.documentElement.removeAttribute('data-font')
  document.documentElement.removeAttribute('data-accent')
  document.documentElement.removeAttribute('style')
  document.documentElement.className = ''
  document.head.replaceChildren()
  document.body.replaceChildren()
  document.title = ''
  vi.unstubAllGlobals()
  vi.useRealTimers()
})
