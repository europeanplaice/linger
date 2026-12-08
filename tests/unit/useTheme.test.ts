import { renderHook, act } from '@testing-library/react'
import { useTheme } from '../../src/hooks/useTheme'

function mockSystemTheme(theme: 'light' | 'dark') {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (query: string) => ({
      matches: theme === 'dark' && query === '(prefers-color-scheme: dark)',
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  })
}

beforeEach(() => {
  localStorage.clear()
  document.documentElement.removeAttribute('data-theme')
})

test('initializes with stored theme from localStorage', () => {
  mockSystemTheme('light')
  localStorage.setItem('linger_theme', 'dark')
  const { result } = renderHook(() => useTheme())
  expect(result.current.mode).toBe('dark')
  expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
})

test('defaults to system when no stored theme', () => {
  mockSystemTheme('light')
  localStorage.removeItem('linger_theme')
  const { result } = renderHook(() => useTheme())
  expect(result.current.mode).toBe('system')
})

test('toggleTheme cycles dark → light → dark', () => {
  mockSystemTheme('light')
  localStorage.setItem('linger_theme', 'dark')
  const { result } = renderHook(() => useTheme())
  expect(result.current.mode).toBe('dark')

  act(() => result.current.toggleTheme())
  expect(result.current.mode).toBe('light')
  expect(localStorage.getItem('linger_theme')).toBe('light')

  act(() => result.current.toggleTheme())
  expect(result.current.mode).toBe('dark')
  expect(localStorage.getItem('linger_theme')).toBe('dark')
})

test('syncs color-scheme and theme-color meta tags with mode', () => {
  mockSystemTheme('light')
  document.head.innerHTML = `
    <meta name="color-scheme" content="light dark" />
    <meta name="theme-color" content="#f8f6f1" media="(prefers-color-scheme: light)" data-theme-color="light" />
    <meta name="theme-color" content="#191816" media="(prefers-color-scheme: dark)" data-theme-color="dark" />
  `
  const { result } = renderHook(() => useTheme())

  act(() => result.current.setMode('dark'))
  expect(document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')?.content).toBe('dark')
  expect(document.querySelector<HTMLMetaElement>('meta[data-theme-color="light"]')?.media).toBe('not all')
  expect(document.querySelector<HTMLMetaElement>('meta[data-theme-color="dark"]')?.media).toBe('all')

  act(() => result.current.setMode('system'))
  expect(document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')?.content).toBe('light dark')
  expect(document.querySelector<HTMLMetaElement>('meta[data-theme-color="light"]')?.media).toBe('(prefers-color-scheme: light)')
  expect(document.querySelector<HTMLMetaElement>('meta[data-theme-color="dark"]')?.media).toBe('(prefers-color-scheme: dark)')
})

test('syncs theme across tabs via storage event', () => {
  mockSystemTheme('light')
  const { result } = renderHook(() => useTheme())
  expect(result.current.mode).toBe('system')

  act(() => {
    localStorage.setItem('linger_theme', 'dark')
    window.dispatchEvent(new StorageEvent('storage', { key: 'linger_theme', newValue: 'dark' }))
  })
  expect(result.current.mode).toBe('dark')
  expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
})

test('effectiveTheme returns system preference when mode is system', () => {
  mockSystemTheme('dark')
  localStorage.removeItem('linger_theme')
  const { result } = renderHook(() => useTheme())
  expect(result.current.effectiveTheme).toBe('dark')
})

test('setMode changes mode to dark and persists to localStorage', () => {
  mockSystemTheme('light')
  const { result } = renderHook(() => useTheme())
  expect(result.current.mode).toBe('system')

  act(() => result.current.setMode('dark'))
  expect(result.current.mode).toBe('dark')
  expect(localStorage.getItem('linger_theme')).toBe('dark')
})

test('setMode changes mode to system and persists to localStorage', () => {
  mockSystemTheme('light')
  localStorage.setItem('linger_theme', 'dark')
  const { result } = renderHook(() => useTheme())

  act(() => result.current.setMode('system'))
  expect(result.current.mode).toBe('system')
  expect(localStorage.getItem('linger_theme')).toBe('system')
})

test('readStoredTheme reads system from localStorage', () => {
  mockSystemTheme('light')
  localStorage.setItem('linger_theme', 'system')
  const { result } = renderHook(() => useTheme())
  expect(result.current.mode).toBe('system')
})

test('toggleTheme from system mode (dark effective) switches to light', () => {
  mockSystemTheme('dark')
  localStorage.removeItem('linger_theme')
  const { result } = renderHook(() => useTheme())
  expect(result.current.mode).toBe('system')
  expect(result.current.effectiveTheme).toBe('dark')

  act(() => result.current.toggleTheme())
  expect(result.current.mode).toBe('light')
  expect(localStorage.getItem('linger_theme')).toBe('light')
})

test('toggleTheme from system mode (light effective) switches to dark', () => {
  mockSystemTheme('light')
  localStorage.removeItem('linger_theme')
  const { result } = renderHook(() => useTheme())
  expect(result.current.mode).toBe('system')
  expect(result.current.effectiveTheme).toBe('light')

  act(() => result.current.toggleTheme())
  expect(result.current.mode).toBe('dark')
  expect(localStorage.getItem('linger_theme')).toBe('dark')
})

test('syncs color-scheme and theme-color meta tags with mode', () => {
  mockSystemTheme('light')
  document.head.innerHTML = `
    <meta name="color-scheme" content="light dark" />
    <meta name="theme-color" content="#f8f6f1" media="(prefers-color-scheme: light)" data-theme-color="light" />
    <meta name="theme-color" content="#191816" media="(prefers-color-scheme: dark)" data-theme-color="dark" />
  `
  const { result } = renderHook(() => useTheme())

  act(() => result.current.setMode('dark'))
  expect(document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')?.content).toBe('dark')
  expect(document.querySelector<HTMLMetaElement>('meta[data-theme-color="light"]')?.media).toBe('not all')
  expect(document.querySelector<HTMLMetaElement>('meta[data-theme-color="dark"]')?.media).toBe('all')

  act(() => result.current.setMode('system'))
  expect(document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')?.content).toBe('light dark')
  expect(document.querySelector<HTMLMetaElement>('meta[data-theme-color="light"]')?.media).toBe('(prefers-color-scheme: light)')
  expect(document.querySelector<HTMLMetaElement>('meta[data-theme-color="dark"]')?.media).toBe('(prefers-color-scheme: dark)')
})

test('syncs theme across tabs via storage event', () => {
  mockSystemTheme('light')
  const { result } = renderHook(() => useTheme())
  expect(result.current.mode).toBe('system')

  act(() => {
    localStorage.setItem('linger_theme', 'dark')
    window.dispatchEvent(new StorageEvent('storage', { key: 'linger_theme', newValue: 'dark' }))
  })
  expect(result.current.mode).toBe('dark')
  expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
})
