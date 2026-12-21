import Std
namespace TodayFab

/-!
Formal model of Linger's mobile Today FAB (`.btn-today-fab`) and
`.editor-textarea` bottom scroll-clearance geometry.

Units: exact twentieths of a CSS pixel (`1px = 20`, `1rem = 20 * rootPx`).
- `1.0rem`  = `20 * rootPx`
- `0.75rem` = `15 * rootPx`
- `2.1rem`  = `42 * rootPx`
- `2.85rem` = `57 * rootPx`  (0.75rem bottom offset + 2.1rem pill height)
- `3.6rem`  = `72 * rootPx`  (0.75rem + 2.1rem + 0.75rem breathing room)
- `6px`     = `120`          (`::after { inset: -6px -8px }`)
- `0.5px`   = `10`           (`Math.round` error bound in `useFooterInset`)
- `7px`     = `140`          (6px tap target + 1px ResizeObserver rounding margin)
-/

structure Layout where
  rootPx       : Nat   -- 1rem in CSS pixels
  safeB        : Nat   -- env(safe-area-inset-bottom) in px
  kbInset      : Nat   -- --mobile-keyboard-inset-bottom in px
  footerH      : Int   -- actual rendered .editor-footer height (1/20 px)
  footerInset  : Int   -- --editor-footer-inset from ResizeObserver (1/20 px)
  appBottomGap : Int   -- layout_vh - app_h (1/20 px; < 0 if 100dvh exceeds fixed CB)
  fabPresent   : Bool  -- !isToday && onGoToToday
  focused      : Bool  -- .editor-textarea:focus
  readOnly     : Bool  -- loadFailed || editorLockUnavailable
  deriving Repr

/-- Bottom edge of `.btn-today-fab` measured upward from layout viewport bottom. -/
def fabBottom (l : Layout) : Int :=
  20 * l.safeB + 20 * l.rootPx + l.footerInset + 15 * l.rootPx

/-- Top edge of `.btn-today-fab` visual pill. -/
def fabTop (l : Layout) : Int :=
  fabBottom l + 42 * l.rootPx

/-- Top edge of `.btn-today-fab::after` expanded tap target (`inset: -6px -8px`). -/
def tapTop (l : Layout) : Int :=
  fabTop l + 120

/-- Bottom edge of `.editor-textarea` measured upward from layout viewport bottom. -/
def taBottom (l : Layout) : Int :=
  l.appBottomGap + 20 * l.safeB + 20 * l.rootPx + l.footerH

/-- Bottom of the last text line when scrolled completely to the bottom. -/
def lastLineBottom (pad : Layout → Int) (l : Layout) : Int :=
  taBottom l + pad l

/-- Exposure in the previous layout, before swapping Today for the clock. -/
def fabExposed (l : Layout) : Bool :=
  l.fabPresent && decide (20 * (l.kbInset : Int) < fabTop l)

/-- `ResizeObserver` `Math.round` error is at most `0.5px` (`10` units). -/
def footerAccurate (l : Layout) : Prop :=
  l.footerInset - l.footerH ≤ 10 ∧ l.footerH - l.footerInset ≤ 10

/-- Previous focus-gated CSS formula (`3.6rem` only when unfocused or readonly). -/
def focusGatedPadBottom (l : Layout) : Int :=
  let extra :=
    if l.fabPresent && !(l.focused && !l.readOnly) then 72 * l.rootPx
    else 20 * l.rootPx
  extra + 20 * l.kbInset

/-- Previous browsing rule:
    `max(calc(3.6rem + 7px), calc(1rem + var(--mobile-save-action-space)))`. -/
def hardenedMaxPadBottom (l : Layout) : Int :=
  let base := 20 * (l.rootPx : Int) + 20 * (l.kbInset : Int)
  if l.fabPresent then
    max (72 * (l.rootPx : Int) + 140) base
  else
    base

-- ── 1. Counterexamples showing why the focus-gated rule was insufficient ──

/-- At `rootPx = 8`, `+0.5px` `Math.round` error pushes `::after` (`-6px`) over `0.75rem`. -/
def root8Witness : Layout := {
  rootPx := 8, safeB := 0, kbInset := 0,
  footerH := 600, footerInset := 610,
  appBottomGap := 0, fabPresent := true, focused := false, readOnly := false
}

theorem counterexample_focus_gated_root8 :
    footerAccurate root8Witness ∧
    lastLineBottom focusGatedPadBottom root8Witness < tapTop root8Witness := by
  unfold footerAccurate
  decide

/-- Focused with hardware/floating keyboard (`kbInset = 0`): FAB stays exposed and overlaps. -/
def hardwareKbWitness : Layout := {
  rootPx := 16, safeB := 0, kbInset := 0,
  footerH := 0, footerInset := 0,
  appBottomGap := 0, fabPresent := true, focused := true, readOnly := false
}

theorem counterexample_focus_gated_hardware_kb :
    fabExposed hardwareKbWitness = true ∧
    lastLineBottom focusGatedPadBottom hardwareKbWitness < fabTop hardwareKbWitness := by
  decide

/-- Focused with partial keyboard (`kbInset = 29px` at `rootPx = 16`): overlaps by `0.6px`. -/
def partialKbWitness : Layout := {
  rootPx := 16, safeB := 0, kbInset := 29,
  footerH := 0, footerInset := 0,
  appBottomGap := 0, fabPresent := true, focused := true, readOnly := false
}

theorem counterexample_focus_gated_partial_kb_29px :
    fabExposed partialKbWitness = true ∧
    lastLineBottom focusGatedPadBottom partialKbWitness < fabTop partialKbWitness := by
  decide

-- ── 2. Global proofs for the previous `hardenedMaxPadBottom` rule ─────

/-- Whenever `.btn-today-fab` is mounted, `appBottomGap ≥ 0`, and `ResizeObserver`
    rounding is within `±0.5px`, the last line ALWAYS clears both the visual pill
    and its `-6px` `::after` tap target for EVERY `rootPx`, `safeB`, `kbInset`,
    `footerH`, `focused`, and `readOnly`. -/
theorem hardened_always_clears_tap_target (l : Layout)
    (hfab : l.fabPresent = true)
    (hgap : l.appBottomGap ≥ 0)
    (hft  : footerAccurate l) :
    lastLineBottom hardenedMaxPadBottom l ≥ tapTop l := by
  unfold lastLineBottom taBottom hardenedMaxPadBottom tapTop fabTop fabBottom footerAccurate at *
  simp [hfab] at *
  omega

/-- Once the virtual keyboard inset reaches `2.6rem + 7px` (e.g. `49px` at
    `rootPx = 16`), `max()` collapses to exactly `1rem + kbInset` — zero double padding. -/
theorem hardened_no_extra_kb_padding (l : Layout)
    (hkb : 20 * (l.kbInset : Int) ≥ 52 * (l.rootPx : Int) + 140) :
    hardenedMaxPadBottom l = 20 * (l.rootPx : Int) + 20 * (l.kbInset : Int) := by
  unfold hardenedMaxPadBottom
  cases l.fabPresent <;> simp <;> omega

/-- When viewing today (`.btn-today-fab` unmounted), padding is exactly `1rem + kbInset`. -/
theorem hardened_today_unchanged (l : Layout)
    (hfab : l.fabPresent = false) :
    hardenedMaxPadBottom l = 20 * (l.rootPx : Int) + 20 * (l.kbInset : Int) := by
  simp [hardenedMaxPadBottom, hfab]

/-- All three previous counterexamples are eliminated by `hardenedMaxPadBottom`. -/
theorem hardened_fixes_all_counterexamples :
    lastLineBottom hardenedMaxPadBottom root8Witness ≥ tapTop root8Witness ∧
    lastLineBottom hardenedMaxPadBottom hardwareKbWitness ≥ tapTop hardwareKbWitness ∧
    lastLineBottom hardenedMaxPadBottom partialKbWitness ≥ tapTop partialKbWitness := by
  decide

-- A short entry stays compact when the 52px probe fits. Otherwise the
-- scroll range grows by 36px at the end. Units below are twentieths of a px.
def editorBottom (l : Layout) : Int :=
  l.appBottomGap + 20 * l.safeB + l.footerH

theorem stable_threshold (remaining : Int) :
    remaining ≤ 2 ↔ remaining + (52 - 16) ≤ 38 := by omega

def textEnd (l : Layout) : Int :=
  editorBottom l + 20 * l.kbInset + 52 * 20

def actionCenter (l : Layout) : Int :=
  20 * l.safeB + l.footerInset + 20 * l.kbInset + 26 * 20

theorem keyboard_independent (l : Layout) (k : Nat) :
    textEnd { l with kbInset := k } - 20 * (k : Int) = editorBottom l + 52 * 20 ∧
    actionCenter { l with kbInset := k } - 20 * (k : Int) =
      actionCenter { l with kbInset := 0 } := by
  simp [textEnd, editorBottom, actionCenter]
  <;> omega

-- Clock radius 22px; Today half-height 17px plus 6px expanded target.
theorem clears_active_control (l : Layout) (hgap : l.appBottomGap ≥ 0)
    (hft : footerAccurate l) :
    textEnd l ≥ actionCenter l + (if l.focused && !l.readOnly then 22 else 23) * 20 := by
  unfold textEnd editorBottom actionCenter footerAccurate at *
  split <;> omega

end TodayFab
