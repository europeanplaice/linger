import { useCallback, useEffect, useLayoutEffect, useRef } from 'react'

// Layout effects run synchronously after DOM mutations but before passive
// effects and paint, which keeps "latest value" reads in effects/handlers
// fresh without writing refs during render (a render React may discard).
const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

// A ref that always holds the latest `value`, updated after commit. Use it to
// read the current value inside callbacks/effects/timeouts that must NOT be
// torn down and recreated whenever the value changes.
export function useLatestRef<T>(value: T) {
  const ref = useRef(value)
  useIsomorphicLayoutEffect(() => {
    ref.current = value
  }, [value])
  return ref
}

// A stable callback whose identity never changes but which always invokes the
// latest `handler`. Lets effects/memoized children depend on it without
// restarting, while still seeing fresh props/state.
export function useEvent<A extends unknown[], R>(handler: (...args: A) => R) {
  const ref = useLatestRef(handler)
  return useCallback((...args: A) => ref.current(...args), [ref])
}
