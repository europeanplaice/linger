import { renderHook, act } from '@testing-library/react'
import { useFontSize } from '../../src/hooks/useFontSize'

beforeEach(() => {
  localStorage.clear()
  document.documentElement.style.removeProperty('--editor-font-size')
})

test('defaults to md when no stored value', () => {
  const { result } = renderHook(() => useFontSize())
  expect(result.current.fontSize).toBe('md')
  expect(document.documentElement.style.getPropertyValue('--editor-font-size')).toBe('1.1rem')
})

test('initializes from stored value in localStorage', () => {
  localStorage.setItem('linger_fontsize', 'lg')
  const { result } = renderHook(() => useFontSize())
  expect(result.current.fontSize).toBe('lg')
  expect(document.documentElement.style.getPropertyValue('--editor-font-size')).toBe('1.25rem')
})

test('ignores invalid stored value and defaults to md', () => {
  localStorage.setItem('linger_fontsize', 'invalid')
  const { result } = renderHook(() => useFontSize())
  expect(result.current.fontSize).toBe('md')
})

test('setFontSize updates state, localStorage, and CSS variable', () => {
  const { result } = renderHook(() => useFontSize())

  act(() => result.current.setFontSize('xl'))
  expect(result.current.fontSize).toBe('xl')
  expect(localStorage.getItem('linger_fontsize')).toBe('xl')
  expect(document.documentElement.style.getPropertyValue('--editor-font-size')).toBe('1.4rem')
})

test('all four sizes apply correct CSS values', () => {
  const { result } = renderHook(() => useFontSize())
  const expected: Record<string, string> = {
    sm: '1rem',
    md: '1.1rem',
    lg: '1.25rem',
    xl: '1.4rem',
  }
  for (const [size, value] of Object.entries(expected)) {
    act(() => result.current.setFontSize(size as 'sm' | 'md' | 'lg' | 'xl'))
    expect(document.documentElement.style.getPropertyValue('--editor-font-size')).toBe(value)
  }
})

test('falls back to md and does not throw when localStorage is unavailable', () => {
  const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
    throw new Error('storage blocked')
  })
  const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('storage blocked')
  })
  try {
    const { result } = renderHook(() => useFontSize())
    expect(result.current.fontSize).toBe('md')
    expect(document.documentElement.style.getPropertyValue('--editor-font-size')).toBe('1.1rem')
    act(() => result.current.setFontSize('lg'))
    expect(result.current.fontSize).toBe('lg')
    expect(document.documentElement.style.getPropertyValue('--editor-font-size')).toBe('1.25rem')
  } finally {
    getItem.mockRestore()
    setItem.mockRestore()
  }
})

