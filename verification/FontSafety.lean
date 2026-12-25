/-
  Formal model for Linger's font stylesheet failure fallback, Japanese system
  font mode scoping, service-worker precaching for LINE Seed JP, and regional
  CSS selector agreement with `src/fonts/entryFontRegions.ts`.
-/

namespace FontSafety

/-! ## 1. Regional stylesheet failure must not report `onRegionalReady = true` -/
namespace StylesheetFailure

inductive SheetOutcome where
  | loaded
  | errorOrOffline
  deriving DecidableEq, Repr

inductive LoadResult where
  | fulfilled (faceCount : Nat)
  | rejected
  deriving DecidableEq, Repr

-- `document.fonts.load()` resolves to `[]` when no `@font-face` rule exists.
def browserFontsLoad (sheet : SheetOutcome) (matchedFaces : Nat) : LoadResult :=
  match sheet with
  | .errorOrOffline => .fulfilled 0
  | .loaded => .fulfilled matchedFaces

-- Previous implementation checked only `status === 'fulfilled'`.
def oldOnRegionalReady (sheet : SheetOutcome) (matchedFaces : Nat) : Bool :=
  match browserFontsLoad sheet matchedFaces with
  | .fulfilled _ => true
  | .rejected => false

theorem old_reports_ready_on_sheet_error :
    oldOnRegionalReady .errorOrOffline 0 = true := by
  rfl

-- Fixed implementation checks `isEntryFontStylesheetLoaded` before loading the
-- regional family and reporting `onRegionalReady`.
def fixedOnRegionalReady (sheet : SheetOutcome) (loadResult : LoadResult) : Bool :=
  match sheet, loadResult with
  | .loaded, .fulfilled _ => true
  | _, _ => false

theorem fixed_never_reports_ready_on_error (r : LoadResult) :
    fixedOnRegionalReady .errorOrOffline r = false := by
  rfl

theorem fixed_reports_ready_iff_loaded_and_fulfilled
    (sheet : SheetOutcome) (r : LoadResult) :
    fixedOnRegionalReady sheet r = true ↔ sheet = .loaded ∧ ∃ n, r = .fulfilled n := by
  cases sheet <;> cases r <;> simp [fixedOnRegionalReady]

end StylesheetFailure

/-! ## 2. Japanese `system` font mode must not select `LINE Seed JP` -/
namespace JapaneseSystemMode

inductive FontMode where
  | sans
  | serif
  | system
  deriving DecidableEq, Repr

inductive DateFont where
  | lineSeedJP
  | serifDisplay
  | nativeSystem
  deriving DecidableEq, Repr

-- Previous selector: `html[lang="ja"]:not([data-font="serif"])`
def oldJaDateFont : FontMode → DateFont
  | .serif => .serifDisplay
  | .sans => .lineSeedJP
  | .system => .lineSeedJP

theorem old_system_mode_uses_webfont :
    oldJaDateFont .system = .lineSeedJP := by
  rfl

-- Fixed selector: `html[lang="ja"]:not([data-font="serif"]):not([data-font="system"])`
def fixedJaDateFont : FontMode → DateFont
  | .serif => .serifDisplay
  | .sans => .lineSeedJP
  | .system => .nativeSystem

theorem fixed_system_mode_uses_native :
    fixedJaDateFont .system = .nativeSystem := by
  rfl

theorem fixed_sans_mode_keeps_line_seed_jp :
    fixedJaDateFont .sans = .lineSeedJP := by
  rfl

end JapaneseSystemMode

/-! ## 3. Service worker precache includes `line-seed-jp` in `sans` mode -/
namespace SwPrecache

inductive FontFamilyAsset where
  | entryFontsJaCss
  | notoSansJpWoff2
  | notoSerifJpWoff2
  | lineSeedJpWoff2
  deriving DecidableEq, Repr

inductive FontMode where
  | sans
  | serif
  deriving DecidableEq, Repr

def oldInBuildJapaneseFonts : FontFamilyAsset → Bool
  | .entryFontsJaCss => true
  | .notoSansJpWoff2 => true
  | .notoSerifJpWoff2 => true
  | .lineSeedJpWoff2 => false

def oldCachedBySw (mode : FontMode) (asset : FontFamilyAsset) : Bool :=
  oldInBuildJapaneseFonts asset &&
  match asset, mode with
  | .entryFontsJaCss, _ => true
  | .notoSansJpWoff2, .sans => true
  | .notoSerifJpWoff2, .serif => true
  | _, _ => false

theorem old_omits_line_seed_jp (mode : FontMode) :
    oldCachedBySw mode .lineSeedJpWoff2 = false := by
  cases mode <;> rfl

def fixedInBuildJapaneseFonts : FontFamilyAsset → Bool
  | _ => true

def fixedCachedBySw (mode : FontMode) (asset : FontFamilyAsset) : Bool :=
  fixedInBuildJapaneseFonts asset &&
  match asset, mode with
  | .entryFontsJaCss, _ => true
  | .notoSansJpWoff2, .sans => true
  | .lineSeedJpWoff2, .sans => true
  | .notoSerifJpWoff2, .serif => true
  | _, _ => false

theorem fixed_sans_caches_line_seed_jp :
    fixedCachedBySw .sans .lineSeedJpWoff2 = true := by
  rfl

theorem fixed_serif_skips_line_seed_jp :
    fixedCachedBySw .serif .lineSeedJpWoff2 = false := by
  rfl

end SwPrecache

/-! ## 4. `entryFontRegions.ts` and `styles.css` agree on every language tag -/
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
