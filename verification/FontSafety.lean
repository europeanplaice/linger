/-
  Formal model for Linger's hybrid font architecture:
  1. `html[lang="ja"]` scopes Japanese system font priority so Japanese UI
     never falls back to Chinese glyphs while English UI stays neutral.
  2. `data-font="system"` excludes Latin webfonts on every surface (both UI
     chrome and entry typography).
  3. Entry snippet surfaces (`SearchBar`, `RecollectionJourney`) carry
     `lang={writing.language}` so excerpts always match the writing region.
  4. `entryFontRegions.ts` and `styles.css` agree on every CJK language tag.
-/

namespace FontSafety

inductive UiLang where
  | en
  | ja
  deriving DecidableEq, Repr

inductive FontMode where
  | sans
  | serif
  | system
  deriving DecidableEq, Repr

inductive OsLocale where
  | osEn
  | osJa
  | osKo
  | osZhHans
  | osZhHant
  | osOther
  deriving DecidableEq, Repr

inductive Surface where
  | uiBody
  | uiDisplay
  | editor
  | relatedPreview
  | searchSnippet
  | recollectionSnippet
  deriving DecidableEq, Repr

inductive LatinFace where
  | interVariable
  | sourceSerif4Variable
  | nativeSystemSans
  deriving DecidableEq, Repr

inductive GlyphRegion where
  | latin
  | ja
  | ko
  | zhHans
  | zhHantTW
  | zhHantHK
  | rtl
  deriving DecidableEq, Repr

inductive WritingLang where
  | en
  | ja
  | ko
  | zhHans
  | zhHantTW
  | zhHantHK
  | zhHantMO
  | ar
  | he
  deriving DecidableEq, Repr

def expectedGlyph : WritingLang → GlyphRegion
  | .en => .latin
  | .ja => .ja
  | .ko => .ko
  | .zhHans => .zhHans
  | .zhHantTW => .zhHantTW
  | .zhHantHK => .zhHantHK
  | .zhHantMO => .zhHantHK
  | .ar => .rtl
  | .he => .rtl

def osDefaultCjkGlyph : OsLocale → GlyphRegion
  | .osJa => .ja
  | .osKo => .ko
  | .osZhHant => .zhHantTW
  | .osEn => .zhHans
  | .osZhHans => .zhHans
  | .osOther => .zhHans

def isEntrySurface : Surface → Bool
  | .editor => true
  | .relatedPreview => true
  | .searchSnippet => true
  | .recollectionSnippet => true
  | .uiBody => false
  | .uiDisplay => false

def isUiChrome : Surface → Bool
  | .uiBody => true
  | .uiDisplay => true
  | _ => false

/-! ## 1. `data-font="system"` never selects a webfont; `serif` scopes to entry surfaces -/
def latinFace (mode : FontMode) (surf : Surface) : LatinFace :=
  match mode, surf with
  | .system, _ => .nativeSystemSans
  | .serif, .uiBody => .interVariable
  | .serif, _ => .sourceSerif4Variable
  | .sans, .uiDisplay => .sourceSerif4Variable
  | .sans, _ => .interVariable

theorem system_mode_never_uses_inter (surf : Surface) :
    latinFace .system surf ≠ .interVariable := by
  cases surf <;> decide

theorem system_mode_never_uses_source_serif (surf : Surface) :
    latinFace .system surf ≠ .sourceSerif4Variable := by
  cases surf <;> decide

theorem serif_mode_keeps_ui_body_sans :
    latinFace .serif .uiBody = .interVariable := by
  decide

theorem serif_mode_uses_source_serif_on_entries (surf : Surface)
    (h : isEntrySurface surf = true) :
    latinFace .serif surf = .sourceSerif4Variable := by
  cases surf <;> simp [isEntrySurface, latinFace] at h ⊢

/-! ## 2. Japanese UI always selects JA glyphs; English UI stays neutral -/
def cjkGlyph (ui : UiLang) (w : WritingLang) (osLoc : OsLocale) (surf : Surface) : GlyphRegion :=
  if isEntrySurface surf then
    expectedGlyph w
  else
    match ui with
    | .ja => .ja
    | .en => osDefaultCjkGlyph osLoc

theorem ja_ui_chrome_always_ja (w : WritingLang) (osLoc : OsLocale) :
    cjkGlyph .ja w osLoc .uiBody = .ja ∧ cjkGlyph .ja w osLoc .uiDisplay = .ja := by
  exact ⟨rfl, rfl⟩

theorem en_ui_chrome_never_forces_ja_on_non_ja_os
    (w : WritingLang) (osLoc : OsLocale) (h : osLoc ≠ .osJa) :
    cjkGlyph .en w osLoc .uiBody ≠ .ja ∧ cjkGlyph .en w osLoc .uiDisplay ≠ .ja := by
  cases osLoc <;> simp [cjkGlyph, isEntrySurface, osDefaultCjkGlyph] at h ⊢

/-! ## 3. All entry and snippet surfaces follow `writing.language` -/
theorem entry_surfaces_match_writing_language
    (ui : UiLang) (w : WritingLang) (osLoc : OsLocale) (surf : Surface)
    (h : isEntrySurface surf = true) :
    cjkGlyph ui w osLoc surf = expectedGlyph w := by
  simp [cjkGlyph, h]

/-! ## 4. `entryFontRegions.ts` and `styles.css` agree on every CJK language tag -/
namespace RegionContract

inductive LangTag where
  | ja
  | ko
  | zhHans
  | zhHantTW
  | zhHantHK
  | zhHantMO
  deriving DecidableEq, Repr

inductive RegionId where
  | ja
  | ko
  | zhHans
  | zhHantTW
  | zhHantHK
  deriving DecidableEq, Repr

def tsRegion : LangTag → RegionId
  | .ja => .ja
  | .ko => .ko
  | .zhHans => .zhHans
  | .zhHantHK => .zhHantHK
  | .zhHantMO => .zhHantHK
  | .zhHantTW => .zhHantTW

def oldCssRegion : LangTag → RegionId
  | .ja => .ja
  | .ko => .ko
  | .zhHans => .zhHans
  | .zhHantHK => .zhHantHK
  | .zhHantMO => .zhHantTW
  | .zhHantTW => .zhHantTW

theorem old_zh_hant_mo_mismatch :
    tsRegion .zhHantMO ≠ oldCssRegion .zhHantMO := by
  decide

def fixedCssRegion : LangTag → RegionId
  | .ja => .ja
  | .ko => .ko
  | .zhHans => .zhHans
  | .zhHantHK => .zhHantHK
  | .zhHantMO => .zhHantHK
  | .zhHantTW => .zhHantTW

theorem fixed_regions_agree (tag : LangTag) :
    tsRegion tag = fixedCssRegion tag := by
  cases tag <;> rfl

end RegionContract

end FontSafety
