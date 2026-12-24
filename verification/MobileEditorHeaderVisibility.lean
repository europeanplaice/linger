import Std
namespace MobileEditorHeaderVisibility

/-!
Formal model of mobile PWA viewport and header visibility when focusing
Linger's EntryEditor textarea while the on-screen keyboard is open.

Models the current implementation:
- index.html: viewport meta has `viewport-fit=cover` without
  `interactive-widget=resizes-content`.
- src/styles.css: `.app` has `height: 100dvh` with
  `padding-top: env(safe-area-inset-top)`, and `body { overflow: hidden }`.
- src/hooks/useKeyboardInset.ts:
  `inset = Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop)`
  published on the next `requestAnimationFrame` as `--mobile-keyboard-inset-bottom`.

Main findings proved below:
1. Because `.editor-header` lives in the layout viewport at `[safeTop, safeTop + headerH]`,
   any visual viewport scroll with `offsetTop > safeTop` clips the date header, and
   `offsetTop >= safeTop + headerH` hides it completely.
2. Before the rAF callback updates `--mobile-keyboard-inset-bottom`, `inset = 0`, so
   focusing a caret at `caretY > visualH` forces the browser to scroll `offsetTop` upward
   enough to clip or completely hide the date header.
3. Subtracting `offsetTop` in `useKeyboardInset` under-reports the keyboard height by
   `offsetTop` and leaves `editorBottom = offsetTop + visualH`, so the hidden-header
   state is a fixed point even after rAF finishes.
4. Pinning the shell to `top = offsetTop` and `height = visualH` (with remaining safe
   area `safeTop - offsetTop`) guarantees the date header stays fully visible for every
   `offsetTop`, preserves the full notch inset when `offsetTop = 0`, and avoids wasting
   vertical space when scrolled past the notch.
-/

structure Device where
  layoutH : Nat
  safeTop : Nat
  headerH : Nat
  hValid : safeTop + headerH ≤ layoutH
  deriving DecidableEq, Repr

structure ScrollState where
  visualH : Nat
  offsetTop : Nat
  caretY : Nat
  deriving DecidableEq, Repr

def headerTop (d : Device) : Nat :=
  d.safeTop

def headerBottom (d : Device) : Nat :=
  d.safeTop + d.headerH

def headerClippedTop (top offsetTop : Nat) : Prop :=
  top < offsetTop

def headerCompletelyHidden (bottom offsetTop : Nat) : Prop :=
  bottom ≤ offsetTop

def headerFullyVisible (top bottom offsetTop visualH : Nat) : Prop :=
  offsetTop ≤ top ∧ bottom ≤ offsetTop + visualH

def caretVisible (caretY offsetTop visualH : Nat) : Prop :=
  offsetTop ≤ caretY ∧ caretY ≤ offsetTop + visualH

-- Truncated Nat subtraction matches `Math.max(0, innerHeight - height - offsetTop)`.
def currentKeyboardInset (layoutH visualH offsetTop : Nat) : Nat :=
  layoutH - visualH - offsetTop

def fullKeyboardHeight (layoutH visualH : Nat) : Nat :=
  layoutH - visualH

def currentEditorBottom (layoutH visualH offsetTop : Nat) : Nat :=
  layoutH - currentKeyboardInset layoutH visualH offsetTop

-- Concrete iPhone-sized standalone PWA example (e.g. 390x844, 47px notch, 52px header).
def iphone14 : Device :=
  { layoutH := 844, safeTop := 47, headerH := 52, hValid := by omega }

-- 1. Current layout: any offsetTop past safeTop clips the date header.
theorem current_clipped_iff (d : Device) (offsetTop : Nat) :
    headerClippedTop (headerTop d) offsetTop ↔ d.safeTop < offsetTop := by
  rfl

theorem current_hidden_when_offset_ge (d : Device) (offsetTop : Nat)
    (h : d.safeTop + d.headerH ≤ offsetTop) :
    headerCompletelyHidden (headerBottom d) offsetTop := by
  exact h

-- 2. Concrete counterexample: keyboard 336px (visualH = 508), user taps at y = 620.
--    Browser scrolls visualViewport.offsetTop to 112 so the caret stays visible.
theorem iphone14_counterexample_date_hidden :
    let st : ScrollState := { visualH := 508, offsetTop := 112, caretY := 620 }
    caretVisible st.caretY st.offsetTop st.visualH ∧
    headerCompletelyHidden (headerBottom iphone14) st.offsetTop ∧
    currentKeyboardInset iphone14.layoutH st.visualH st.offsetTop = 224 ∧
    fullKeyboardHeight iphone14.layoutH st.visualH = 336 ∧
    currentEditorBottom iphone14.layoutH st.visualH st.offsetTop = st.offsetTop + st.visualH := by
  simp [caretVisible, headerCompletelyHidden, headerBottom, iphone14,
        currentKeyboardInset, fullKeyboardHeight, currentEditorBottom]

-- 3. Counterexample on devices with no top safe-area inset (e.g. Android / flat bezel):
--    even a 1px visual viewport scroll clips the date header.
theorem no_safe_top_any_scroll_clips (d : Device) (offsetTop : Nat)
    (hsafe : d.safeTop = 0) (hoff : 0 < offsetTop) :
    headerClippedTop (headerTop d) offsetTop := by
  simp [headerClippedTop, headerTop, hsafe, hoff]

-- 4. useKeyboardInset systematically under-reports keyboard height whenever offsetTop > 0.
theorem current_inset_underreports_keyboard (layoutH visualH offsetTop : Nat)
    (hbound : offsetTop + visualH ≤ layoutH) (hoff : 0 < offsetTop) :
    currentKeyboardInset layoutH visualH offsetTop < fullKeyboardHeight layoutH visualH := by
  unfold currentKeyboardInset fullKeyboardHeight
  omega

-- 5. Fixed-point theorem: after useKeyboardInset updates --mobile-keyboard-inset-bottom,
--    the editor bottom equals `offsetTop + visualH`. Nothing pulls offsetTop back to 0.
theorem current_inset_is_fixed_point (layoutH visualH offsetTop : Nat)
    (hbound : offsetTop + visualH ≤ layoutH) :
    currentEditorBottom layoutH visualH offsetTop = offsetTop + visualH := by
  unfold currentEditorBottom currentKeyboardInset
  omega

theorem current_inset_keeps_scrolled_caret_visible (layoutH visualH offsetTop caretY : Nat)
    (hbound : offsetTop + visualH ≤ layoutH)
    (hc : caretVisible caretY offsetTop visualH) :
    offsetTop ≤ caretY ∧ caretY ≤ currentEditorBottom layoutH visualH offsetTop := by
  rw [current_inset_is_fixed_point layoutH visualH offsetTop hbound]
  exact hc

-- 6. rAF race theorem: before the rAF updates `--mobile-keyboard-inset-bottom`,
--    tapping below `visualH + safeTop` forces any caret-preserving scroll to clip
--    the date header; tapping at or below `visualH + safeTop + headerH` hides it.
theorem raf_race_forces_clip (d : Device) (st : ScrollState)
    (hc : caretVisible st.caretY st.offsetTop st.visualH)
    (hlow : st.visualH + d.safeTop < st.caretY) :
    headerClippedTop (headerTop d) st.offsetTop := by
  unfold headerClippedTop headerTop
  unfold caretVisible at hc
  omega

theorem raf_race_forces_complete_hide (d : Device) (st : ScrollState)
    (hc : caretVisible st.caretY st.offsetTop st.visualH)
    (hlow : st.visualH + d.safeTop + d.headerH ≤ st.caretY) :
    headerCompletelyHidden (headerBottom d) st.offsetTop := by
  unfold headerCompletelyHidden headerBottom
  unfold caretVisible at hc
  omega

-- 7. Fix A: `interactive-widget=resizes-content` (Chromium/Android).
--    Layout viewport shrinks to visualH and offsetTop remains 0.
theorem resizes_content_header_visible (d : Device) (visualH : Nat)
    (hfit : d.safeTop + d.headerH ≤ visualH) :
    headerFullyVisible (headerTop d) (headerBottom d) 0 visualH := by
  unfold headerFullyVisible headerTop headerBottom
  omega

-- 8. Fix B: Pin the app shell to the visual viewport (`top = offsetTop`, `height = visualH`)
--    with remaining safe-area inset `remainingSafeTop = safeTop - offsetTop`.
--    This also works on iOS Safari / standalone PWA where `interactive-widget` is ignored.
def remainingSafeTop (d : Device) (offsetTop : Nat) : Nat :=
  d.safeTop - offsetTop

def pinnedHeaderTop (d : Device) (offsetTop : Nat) : Nat :=
  offsetTop + remainingSafeTop d offsetTop

def pinnedHeaderBottom (d : Device) (offsetTop : Nat) : Nat :=
  pinnedHeaderTop d offsetTop + d.headerH

-- When not scrolled, the full safe-area notch inset is preserved.
theorem pinned_preserves_safe_top_at_rest (d : Device) :
    pinnedHeaderTop d 0 = d.safeTop := by
  simp [pinnedHeaderTop, remainingSafeTop]

-- When scrolled past the notch, the header sits flush with the top of the visual viewport
-- instead of wasting an extra `safeTop` pixels above the keyboard.
theorem pinned_avoids_double_safe_top (d : Device) (offsetTop : Nat)
    (hscroll : d.safeTop ≤ offsetTop) :
    pinnedHeaderTop d offsetTop = offsetTop := by
  unfold pinnedHeaderTop remainingSafeTop
  omega

-- In all scroll states, remainingSafeTop <= safeTop.
theorem pinned_header_never_lower_than_full_safe_top (d : Device) (offsetTop : Nat) :
    pinnedHeaderTop d offsetTop ≤ offsetTop + d.safeTop := by
  unfold pinnedHeaderTop remainingSafeTop
  omega

-- Main safety theorem: the pinned date header is ALWAYS fully visible inside the
-- visual viewport for every offsetTop, as long as the visual viewport can fit the header
-- (plus any remaining safe-area inset).
theorem pinned_header_always_visible (d : Device) (offsetTop visualH : Nat)
    (hfit : remainingSafeTop d offsetTop + d.headerH ≤ visualH) :
    headerFullyVisible (pinnedHeaderTop d offsetTop) (pinnedHeaderBottom d offsetTop) offsetTop visualH := by
  unfold headerFullyVisible pinnedHeaderBottom pinnedHeaderTop
  omega

theorem pinned_header_visible_whenever_safe_and_header_fit (d : Device) (offsetTop visualH : Nat)
    (hfit : d.safeTop + d.headerH ≤ visualH) :
    headerFullyVisible (pinnedHeaderTop d offsetTop) (pinnedHeaderBottom d offsetTop) offsetTop visualH := by
  apply pinned_header_always_visible
  unfold remainingSafeTop
  omega

-- Concrete check on the exact same iPhone 14 counterexample state:
-- with the pinned shell, the date header sits cleanly at [112, 164] inside [112, 620].
theorem iphone14_fixed_date_visible :
    let st : ScrollState := { visualH := 508, offsetTop := 112, caretY := 620 }
    pinnedHeaderTop iphone14 st.offsetTop = 112 ∧
    pinnedHeaderBottom iphone14 st.offsetTop = 164 ∧
    headerFullyVisible
      (pinnedHeaderTop iphone14 st.offsetTop)
      (pinnedHeaderBottom iphone14 st.offsetTop)
      st.offsetTop
      st.visualH := by
  simp [pinnedHeaderTop, pinnedHeaderBottom, remainingSafeTop, headerFullyVisible, iphone14]

end MobileEditorHeaderVisibility
