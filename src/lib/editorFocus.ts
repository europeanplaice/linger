// Pure state machine for mobile editor focus-in / focus-out chrome visibility
// and blur-flush / focus-steal policy. Mirrored by verification/EditorFocus.lean
// and verification/editor_focus_z3.py.

export interface EditorFocusSignals {
  autoSave: boolean
  saveAction: boolean
  isOnline: boolean
  hasConflict: boolean
}

export interface EditorFocusState {
  focused: boolean
  metaPinned: boolean
}

export type EditorControlIntent = 'keepEditing' | 'switchContext' | 'dismissOnly'

export const INITIAL_EDITOR_FOCUS_STATE: EditorFocusState = {
  focused: false,
  metaPinned: false,
}

export function isMobileMetaUrgent(signals: EditorFocusSignals): boolean {
  return !signals.autoSave || signals.saveAction || !signals.isOnline || signals.hasConflict
}

export function transitionEditorFocusIn(signals: EditorFocusSignals): EditorFocusState {
  return { focused: true, metaPinned: isMobileMetaUrgent(signals) }
}

export function transitionEditorFocusTick(
  state: EditorFocusState,
  signals: EditorFocusSignals,
): EditorFocusState {
  if (!state.focused) return INITIAL_EDITOR_FOCUS_STATE
  const metaPinned = state.metaPinned || isMobileMetaUrgent(signals)
  if (state.metaPinned === metaPinned) return state
  return { focused: true, metaPinned }
}

export function transitionEditorFocusOut(): EditorFocusState {
  return INITIAL_EDITOR_FOCUS_STATE
}

// Evaluate both the latched flag and live urgent signals so urgent states
// never wait a frame to become visible during render.
export function shouldKeepMobileMetaVisible(
  state: EditorFocusState,
  signals: EditorFocusSignals,
): boolean {
  if (!state.focused) return true
  return state.metaPinned || isMobileMetaUrgent(signals)
}

export function shouldPreventFocusSteal(intent: EditorControlIntent): boolean {
  return intent === 'keepEditing'
}

export function shouldFlushOnBlur(
  intent: EditorControlIntent,
  isComposing: boolean,
  isDirty: boolean,
): boolean {
  return !shouldPreventFocusSteal(intent) && !isComposing && isDirty
}
