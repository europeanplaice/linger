import Std
namespace StartupPreviewShift

/-!
Formal model of BOTH the vertical AND horizontal layout shifts during the
transition from `App.tsx`'s restoring shell (`<div class="restoring-editor-body">`
wrapping `<StartupEntryPreview/>`) to `EntryEditor`'s live `<motion.textarea>`
inside `.editor-scroll-wrap`.

Units: exact CSS pixels (`Int`, scaled to half-pixels where `/ 2` is needed).
-/

structure Geometry where
  wrapTop     : Int
  wrapH       : Int
  entryPadTop : Int
  statusH     : Int
  deriving Repr

/-- Live editable textarea geometry once loading completes. -/
def liveTextareaTop (g : Geometry) : Int := g.wrapTop
def liveTextStartY  (g : Geometry) : Int := liveTextareaTop g + g.entryPadTop
def liveTextareaH   (g : Geometry) : Int := g.wrapH

/-- Previous `StartupEntryPreview`: `<p>` sits in normal flow above `<textarea>`. -/
def flowPreviewTextareaTop (g : Geometry) : Int := g.wrapTop + g.statusH
def flowPreviewTextStartY  (g : Geometry) : Int := flowPreviewTextareaTop g + g.entryPadTop
def flowPreviewTextareaH   (g : Geometry) : Int := g.wrapH - g.statusH

/-- Out-of-flow status pill (`position: absolute; inset-block-end: 0.75rem`). -/
def overlayPreviewTextareaTop (g : Geometry) : Int := g.wrapTop
def overlayPreviewTextStartY  (g : Geometry) : Int := overlayPreviewTextareaTop g + g.entryPadTop
def overlayPreviewTextareaH   (g : Geometry) : Int := g.wrapH

-- ── 1. Vertical shift counterexamples and global zero-shift proof ─────────

def currentShiftWitness1Line : Geometry :=
  { wrapTop := 100, wrapH := 500, entryPadTop := 13, statusH := 20 }

def currentShiftWitness2Lines : Geometry :=
  { wrapTop := 100, wrapH := 500, entryPadTop := 13, statusH := 41 }

theorem counterexample_flow_shifts_1line :
    flowPreviewTextStartY currentShiftWitness1Line - liveTextStartY currentShiftWitness1Line = 20 ∧
    liveTextareaH currentShiftWitness1Line - flowPreviewTextareaH currentShiftWitness1Line = 20 := by
  decide

theorem counterexample_flow_shifts_2lines :
    flowPreviewTextStartY currentShiftWitness2Lines - liveTextStartY currentShiftWitness2Lines = 41 := by
  decide

theorem flow_always_shifts (g : Geometry) (hStatus : g.statusH > 0) :
    flowPreviewTextareaTop g > liveTextareaTop g ∧
    flowPreviewTextStartY g > liveTextStartY g ∧
    flowPreviewTextareaH g < liveTextareaH g := by
  simp only [flowPreviewTextareaTop, liveTextareaTop, flowPreviewTextStartY, liveTextStartY,
             flowPreviewTextareaH, liveTextareaH]
  omega

theorem overlay_zero_layout_shift (g : Geometry) :
    overlayPreviewTextareaTop g = liveTextareaTop g ∧
    overlayPreviewTextStartY g = liveTextStartY g ∧
    overlayPreviewTextareaH g = liveTextareaH g := by
  simp only [overlayPreviewTextareaTop, liveTextareaTop, overlayPreviewTextStartY, liveTextStartY,
             overlayPreviewTextareaH, liveTextareaH]
  exact ⟨trivial, trivial, trivial⟩

-- ── 2. Horizontal double-inset shift in `.restoring-editor-body` ──────────

structure WidthGeom where
  viewportW : Int  -- .main / .editor width (CSS px)
  padSide   : Int  -- horizontal padding on .editor-textarea (16 on mobile, 32 on desktop min)
  contentW  : Int  -- --editor-content-width (616 on desktop)
  deriving Repr

/-- Buggy mobile `.restoring-editor-body` matched `.editor > :not(.editor-scroll-wrap)...`,
    receiving `width: calc(100% - 2*padSide)` AND inner `padding-inline: padSide`. -/
def buggyMobilePreviewTextW (w : WidthGeom) : Int :=
  (w.viewportW - 2 * w.padSide) - 2 * w.padSide

def liveMobileTextW (w : WidthGeom) : Int :=
  w.viewportW - 2 * w.padSide

def mobileDoubleInsetWitness : WidthGeom :=
  { viewportW := 390, padSide := 16, contentW := 616 }

theorem counterexample_mobile_restoring_horizontal_shift :
    liveMobileTextW mobileDoubleInsetWitness - buggyMobilePreviewTextW mobileDoubleInsetWitness = 32 := by
  decide

/-- Fixed mobile `.restoring-editor-body` is excluded from the width clamp, matching `.editor-scroll-wrap`. -/
def fixedMobilePreviewTextW (w : WidthGeom) : Int :=
  w.viewportW - 2 * w.padSide

theorem mobile_restoring_zero_horizontal_shift (w : WidthGeom) :
    fixedMobilePreviewTextW w = liveMobileTextW w := by
  rfl

/-- Buggy desktop `.restoring-editor-body` received `width: contentW` (`616px`) AND inner
    `padding-inline: max(2rem, (100% - 616)/2) = 2rem` (`32px` each side). -/
def buggyDesktopPreviewTextW (w : WidthGeom) : Int :=
  w.contentW - 2 * w.padSide

def liveDesktopTextW (w : WidthGeom) : Int :=
  w.contentW

def desktopDoubleInsetWitness : WidthGeom :=
  { viewportW := 1200, padSide := 32, contentW := 616 }

theorem counterexample_desktop_restoring_horizontal_shift :
    liveDesktopTextW desktopDoubleInsetWitness - buggyDesktopPreviewTextW desktopDoubleInsetWitness = 64 := by
  decide

theorem desktop_restoring_zero_horizontal_shift (w : WidthGeom) :
    liveDesktopTextW w = w.contentW := by
  rfl

end StartupPreviewShift
