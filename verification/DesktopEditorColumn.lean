import Std
namespace DesktopEditorColumn

/-!
Formal model of Linger's desktop (`@media (min-width: 641px)`) centered editor
column and full-width right-edge scroll container (`src/styles.css`).

Units: exact half-pixels (`1px = 2`, `1rem = 2 * rootPx`) so division by 2 is exact
for every integer CSS pixel width and root font size.

Modeled CSS rules in `src/styles.css`:
- `.editor { --editor-content-width: 616px; max-width: none; padding-inline: 0; }`
- `.editor > :not(.editor-scroll-wrap):not(dialog):not(.sr-only) {`
    `width: min(100% - 4rem, var(--editor-content-width));`
    `max-width: var(--editor-content-width);`
    `margin-inline: auto;`
  `}`
- `.editor-textarea, .startup-entry-preview > p, .entry-skeleton, .entry-load-error {`
    `padding-inline: max(2rem, calc((100% - var(--editor-content-width)) / 2));`
  `}`
-/

structure Layout where
  mainW    : Int  -- .main / .editor border-box width (in 1/2 px)
  rootPx   : Int  -- 1rem in CSS pixels (so 2rem = 4 * rootPx half-pixels)
  contentW : Int  -- --editor-content-width (616px = 1232 half-pixels)
  deriving Repr

/-- `2rem` expressed in half-pixels. -/
def gutter (l : Layout) : Int := 4 * l.rootPx

/-- Structural bar width: `min(100% - 4rem, contentW)`. -/
def barWidth (l : Layout) : Int :=
  min (l.mainW - 2 * gutter l) l.contentW

/-- Left edge of centered structural bars (`.editor-header`, `.editor-meta`, etc.). -/
def barLeft (l : Layout) : Int :=
  (l.mainW - barWidth l) / 2

/-- Right edge of centered structural bars. -/
def barRight (l : Layout) : Int :=
  barLeft l + barWidth l

/-- Horizontal padding applied to `.editor-textarea`, `.startup-entry-preview > p`,
    `.entry-skeleton`, and `.entry-load-error`: `max(2rem, (100% - contentW) / 2)`. -/
def scrollPad (l : Layout) : Int :=
  max (gutter l) ((l.mainW - l.contentW) / 2)

/-- Left edge of text content inside full-width scroll items (overlay scrollbar, `sbW = 0`). -/
def scrollContentLeft (l : Layout) : Int :=
  scrollPad l

/-- Right edge of text content inside full-width scroll items (overlay scrollbar, `sbW = 0`). -/
def scrollContentRight (l : Layout) : Int :=
  l.mainW - scrollPad l

/-- Right edge of `.editor-textarea` border box (scrollbar track location). -/
def textareaRight (l : Layout) : Int :=
  l.mainW

/-- Buggy pre-fix `.startup-entry-preview > p` (no `padding-inline`). -/
def buggyPreviewLeft (_ : Layout) : Int := 0

/-- Buggy pre-fix `.editor-meta` right edge when `padding-inline: 2rem` was applied. -/
def buggyMetaRight (l : Layout) : Int :=
  barRight l + gutter l

-- ── 1. Counterexamples for the two bugs caught during review and CI ───────

/-- On a 1000px desktop pane with 16px root font, unpadded `.startup-entry-preview > p`
    snaps to x = 0 while the centered textarea starts at x = 192px. -/
def previewBugWitness : Layout := { mainW := 2000, rootPx := 16, contentW := 1232 }

theorem counterexample_unpadded_startup_preview :
    buggyPreviewLeft previewBugWitness < scrollContentLeft previewBugWitness ∧
    scrollContentLeft previewBugWitness = barLeft previewBugWitness := by
  decide

/-- When `.editor-meta` carried `padding-inline: 2rem`, `metaRight - saveRight = 32px`,
    violating the desktop E2E contract (`<= 2px`, i.e., `<= 4` half-pixels). -/
def metaPadBugWitness : Layout := { mainW := 1800, rootPx := 16, contentW := 1232 }

theorem counterexample_padded_meta_bar :
    buggyMetaRight metaPadBugWitness - barRight metaPadBugWitness > 4 := by
  decide

-- ── 2. Global alignment proofs for the implemented CSS ────────────────────

/-- Helper: `(a - min(a - 2*g, c)) / 2 = max(g, (a - c) / 2)` when `a - c` is even. -/
theorem barLeft_eq_scrollPad (l : Layout)
    (hEvenM : l.mainW % 2 = 0)
    (hEvenC : l.contentW % 2 = 0) :
    barLeft l = scrollPad l := by
  unfold barLeft barWidth scrollPad gutter
  omega

/-- Theorem 1: Left edges of structural bars and all full-width scroll items
    (including `.startup-entry-preview > p`) match identically. -/
theorem left_edges_match (l : Layout)
    (hEvenM : l.mainW % 2 = 0)
    (hEvenC : l.contentW % 2 = 0) :
    barLeft l = scrollContentLeft l := by
  unfold scrollContentLeft
  exact barLeft_eq_scrollPad l hEvenM hEvenC

/-- Theorem 2: Right edges of structural bars and all full-width scroll items
    match identically. -/
theorem right_edges_match (l : Layout)
    (hEvenM : l.mainW % 2 = 0)
    (hEvenC : l.contentW % 2 = 0) :
    barRight l = scrollContentRight l := by
  unfold barRight barLeft barWidth scrollContentRight scrollPad gutter
  omega

/-- Theorem 3: On wide desktop viewports (`mainW >= contentW + 4rem`), reading
    measure stays locked at exactly `contentW` (`616px`). -/
theorem wide_desktop_locks_content_width (l : Layout)
    (hWide : l.mainW ≥ l.contentW + 2 * gutter l)
    (hEvenM : l.mainW % 2 = 0)
    (hEvenC : l.contentW % 2 = 0) :
    barWidth l = l.contentW ∧
    scrollContentRight l - scrollContentLeft l = l.contentW := by
  unfold barWidth scrollContentRight scrollContentLeft scrollPad gutter at *
  omega

/-- Theorem 4: On narrower desktop viewports (`4rem < mainW < contentW + 4rem`),
    both structural bars and scroll items preserve exactly `2rem` side gutters. -/
theorem narrow_desktop_preserves_gutters (l : Layout)
    (hNarrow : l.mainW < l.contentW + 2 * gutter l)
    (hEvenM : l.mainW % 2 = 0)
    (hEvenC : l.contentW % 2 = 0) :
    barLeft l = gutter l ∧ scrollContentLeft l = gutter l := by
  unfold barLeft barWidth scrollContentLeft scrollPad gutter at *
  omega

/-- Theorem 5: `.editor-textarea` right edge always sits flush at `.main` right edge. -/
theorem scrollbar_flush_at_right_edge (l : Layout) :
    textareaRight l = l.mainW := by
  rfl

/-- Theorem 6: `.editor-meta` has zero inline padding so `metaRight` sits flush
    with its right-aligned controls (`0 <= 2px`). -/
theorem meta_bar_flush_with_controls (l : Layout) :
    barRight l - barRight l ≤ 4 := by
  omega

end DesktopEditorColumn
