import { describe, expect, it } from 'vitest'
import {
  INITIAL_EDITOR_FOCUS_STATE,
  isMobileMetaUrgent,
  shouldFlushOnBlur,
  shouldKeepMobileMetaVisible,
  shouldPreventFocusSteal,
  transitionEditorFocusIn,
  transitionEditorFocusOut,
  transitionEditorFocusTick,
  type EditorFocusSignals,
} from '../../src/lib/editorFocus'

const calmSignals: EditorFocusSignals = {
  autoSave: true,
  saveAction: false,
  isOnline: true,
  hasConflict: false,
}

describe('editorFocus state machine', () => {
  it('starts unfocused with meta visible and latch cleared', () => {
    expect(shouldKeepMobileMetaVisible(INITIAL_EDITOR_FOCUS_STATE, calmSignals)).toBe(true)
    expect(isMobileMetaUrgent(calmSignals)).toBe(false)
  })

  it('collapses mobile meta on calm auto-save focus-in', () => {
    const state = transitionEditorFocusIn(calmSignals)
    expect(state).toEqual({ focused: true, metaPinned: false })
    expect(shouldKeepMobileMetaVisible(state, calmSignals)).toBe(false)
  })

  it('keeps mobile meta expanded on focus-in when any urgent signal is active', () => {
    const urgentCases: EditorFocusSignals[] = [
      { ...calmSignals, autoSave: false },
      { ...calmSignals, saveAction: true },
      { ...calmSignals, isOnline: false },
      { ...calmSignals, hasConflict: true },
    ]
    for (const signals of urgentCases) {
      const state = transitionEditorFocusIn(signals)
      expect(state).toEqual({ focused: true, metaPinned: true })
      expect(shouldKeepMobileMetaVisible(state, signals)).toBe(true)
    }
  })

  it('latches metaPinned monotonically within a single focus session', () => {
    const focused = transitionEditorFocusIn(calmSignals)
    const offline = transitionEditorFocusTick(focused, { ...calmSignals, isOnline: false })
    expect(offline).toEqual({ focused: true, metaPinned: true })
    expect(shouldKeepMobileMetaVisible(offline, { ...calmSignals, isOnline: false })).toBe(true)

    // Returning online mid-focus must not collapse the row while typing.
    const backOnline = transitionEditorFocusTick(offline, calmSignals)
    expect(backOnline).toEqual({ focused: true, metaPinned: true })
    expect(shouldKeepMobileMetaVisible(backOnline, calmSignals)).toBe(true)
    // Stable reference when nothing changes.
    expect(transitionEditorFocusTick(backOnline, calmSignals)).toBe(backOnline)
  })

  it('surfaces live urgent signals immediately even before the tick effect runs', () => {
    const focused = transitionEditorFocusIn(calmSignals)
    expect(shouldKeepMobileMetaVisible(focused, { ...calmSignals, saveAction: true })).toBe(true)
    expect(shouldKeepMobileMetaVisible(focused, { ...calmSignals, isOnline: false })).toBe(true)
    expect(shouldKeepMobileMetaVisible(focused, { ...calmSignals, hasConflict: true })).toBe(true)
    expect(shouldKeepMobileMetaVisible(focused, { ...calmSignals, autoSave: false })).toBe(true)
  })

  it('restores chrome and resets latch on focus-out so the next calm session starts collapsed', () => {
    const pinned = transitionEditorFocusIn({ ...calmSignals, hasConflict: true })
    const blurred = transitionEditorFocusOut()
    expect(blurred).toEqual(INITIAL_EDITOR_FOCUS_STATE)
    expect(shouldKeepMobileMetaVisible(blurred, calmSignals)).toBe(true)
    expect(pinned.metaPinned).toBe(true)

    const nextCalm = transitionEditorFocusIn(calmSignals)
    expect(nextCalm).toEqual({ focused: true, metaPinned: false })
    expect(shouldKeepMobileMetaVisible(nextCalm, calmSignals)).toBe(false)
  })

  it('does not pin when ticking while unfocused', () => {
    const next = transitionEditorFocusTick(INITIAL_EDITOR_FOCUS_STATE, { ...calmSignals, isOnline: false })
    expect(next).toEqual(INITIAL_EDITOR_FOCUS_STATE)
  })
})

describe('editorFocus blur-flush and focus-steal policy', () => {
  it('only prevents focus steal for keepEditing controls', () => {
    expect(shouldPreventFocusSteal('keepEditing')).toBe(true)
    expect(shouldPreventFocusSteal('switchContext')).toBe(false)
    expect(shouldPreventFocusSteal('dismissOnly')).toBe(false)
  })

  it('never blur-flushes during keepEditing taps or IME composition', () => {
    expect(shouldFlushOnBlur('keepEditing', false, true)).toBe(false)
    expect(shouldFlushOnBlur('switchContext', true, true)).toBe(false)
    expect(shouldFlushOnBlur('dismissOnly', true, true)).toBe(false)
    expect(shouldFlushOnBlur('switchContext', false, false)).toBe(false)
  })

  it('flushes on switchContext or dismissOnly when dirty and not composing', () => {
    expect(shouldFlushOnBlur('switchContext', false, true)).toBe(true)
    expect(shouldFlushOnBlur('dismissOnly', false, true)).toBe(true)
  })
})
