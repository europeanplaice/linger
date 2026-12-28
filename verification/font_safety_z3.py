#!/usr/bin/env python3
"""
Z3 verification model for Linger's hybrid font architecture:
  - Latin webfonts (`Inter Variable`, `Source Serif 4 Variable`) in sans/serif
  - Native system fonts on every surface in `system` mode
  - `html[lang="ja"]` scopes Japanese font priority for UI chrome
  - `lang={writing.language}` on editor, related preview, search snippets,
    and recollection card snippets isolates regional CJK glyphs
"""
import sys
from z3 import And, Const, EnumSort, If, Implies, Not, Or, Solver, unsat

UiLang, (UI_EN, UI_JA) = EnumSort("UiLang", ["en", "ja"])
WritingLang, (
    W_EN,
    W_JA,
    W_KO,
    W_ZH_HANS,
    W_ZH_HANT_TW,
    W_ZH_HANT_HK,
    W_ZH_HANT_MO,
    W_AR,
    W_HE,
) = EnumSort(
    "WritingLang",
    ["en", "ja", "ko", "zh-Hans", "zh-Hant-TW", "zh-Hant-HK", "zh-Hant-MO", "ar", "he"],
)
FontMode, (MODE_SANS, MODE_SERIF, MODE_SYSTEM) = EnumSort(
    "FontMode", ["sans", "serif", "system"]
)
OsLocale, (OS_EN, OS_JA, OS_KO, OS_ZH_HANS, OS_ZH_HANT, OS_OTHER) = EnumSort(
    "OsLocale", ["os_en", "os_ja", "os_ko", "os_zh_hans", "os_zh_hant", "os_other"]
)
Surface, (
    SURF_UI_BODY,
    SURF_UI_DISPLAY,
    SURF_EDITOR,
    SURF_RELATED_PREVIEW,
    SURF_SEARCH_SNIPPET,
    SURF_RECOLLECTION_SNIPPET,
) = EnumSort(
    "Surface",
    [
        "ui_body",
        "ui_display",
        "editor",
        "related_preview",
        "search_snippet",
        "recollection_snippet",
    ],
)
GlyphRegion, (
    GLYPH_LATIN,
    GLYPH_JA,
    GLYPH_KO,
    GLYPH_ZH_HANS,
    GLYPH_ZH_HANT_TW,
    GLYPH_ZH_HANT_HK,
    GLYPH_RTL,
) = EnumSort(
    "GlyphRegion",
    ["latin", "ja", "ko", "zh-Hans", "zh-Hant-TW", "zh-Hant-HK", "rtl"],
)
LatinFace, (LATIN_INTER, LATIN_SOURCE_SERIF, LATIN_SYSTEM_SANS) = EnumSort(
    "LatinFace", ["Inter Variable", "Source Serif 4 Variable", "system-ui"]
)


def is_entry_surface(surf):
    return Or(
        surf == SURF_EDITOR,
        surf == SURF_RELATED_PREVIEW,
        surf == SURF_SEARCH_SNIPPET,
        surf == SURF_RECOLLECTION_SNIPPET,
    )


def expected_glyph(w):
    return If(
        w == W_JA,
        GLYPH_JA,
        If(
            w == W_KO,
            GLYPH_KO,
            If(
                w == W_ZH_HANS,
                GLYPH_ZH_HANS,
                If(
                    w == W_ZH_HANT_TW,
                    GLYPH_ZH_HANT_TW,
                    If(
                        Or(w == W_ZH_HANT_HK, w == W_ZH_HANT_MO),
                        GLYPH_ZH_HANT_HK,
                        If(Or(w == W_AR, w == W_HE), GLYPH_RTL, GLYPH_LATIN),
                    ),
                ),
            ),
        ),
    )


def os_default_cjk_glyph(os_loc):
    return If(
        os_loc == OS_JA,
        GLYPH_JA,
        If(
            os_loc == OS_KO,
            GLYPH_KO,
            If(os_loc == OS_ZH_HANT, GLYPH_ZH_HANT_TW, GLYPH_ZH_HANS),
        ),
    )


def latin_face(mode, surf):
    return If(
        mode == MODE_SYSTEM,
        LATIN_SYSTEM_SANS,
        If(
            Or(mode == MODE_SERIF, surf == SURF_UI_DISPLAY),
            LATIN_SOURCE_SERIF,
            LATIN_INTER,
        ),
    )


def cjk_glyph(ui, w, os_loc, surf):
    return If(
        is_entry_surface(surf),
        expected_glyph(w),
        If(ui == UI_JA, GLYPH_JA, os_default_cjk_glyph(os_loc)),
    )


def assert_unsat(name, formula):
    s = Solver()
    ui = Const("ui", UiLang)
    w = Const("writing", WritingLang)
    mode = Const("mode", FontMode)
    os_loc = Const("os_locale", OsLocale)
    surf = Const("surface", Surface)
    s.add(Not(formula(ui, w, mode, os_loc, surf)))
    result = s.check()
    if result != unsat:
        print(f"FAIL: {name}: {s.model()}", file=sys.stderr)
        sys.exit(1)
    print(f"PASS: {name}")


if __name__ == "__main__":
    assert_unsat(
        "P1: ja UI chrome always renders JA kanji regardless of OS locale",
        lambda ui, w, mode, os_loc, surf: Implies(
            And(ui == UI_JA, Or(surf == SURF_UI_BODY, surf == SURF_UI_DISPLAY)),
            cjk_glyph(ui, w, os_loc, surf) == GLYPH_JA,
        ),
    )
    assert_unsat(
        "P2: editor and related preview match writing language region",
        lambda ui, w, mode, os_loc, surf: Implies(
            Or(surf == SURF_EDITOR, surf == SURF_RELATED_PREVIEW),
            cjk_glyph(ui, w, os_loc, surf) == expected_glyph(w),
        ),
    )
    assert_unsat(
        "P3: search and recollection snippets match writing language region",
        lambda ui, w, mode, os_loc, surf: Implies(
            Or(surf == SURF_SEARCH_SNIPPET, surf == SURF_RECOLLECTION_SNIPPET),
            cjk_glyph(ui, w, os_loc, surf) == expected_glyph(w),
        ),
    )
    assert_unsat(
        "P4: system mode never selects a webfont on any surface",
        lambda ui, w, mode, os_loc, surf: Implies(
            mode == MODE_SYSTEM,
            latin_face(mode, surf) == LATIN_SYSTEM_SANS,
        ),
    )
    assert_unsat(
        "P5: en UI chrome never forces JA font stack on non-JA OS",
        lambda ui, w, mode, os_loc, surf: Implies(
            And(
                ui == UI_EN,
                os_loc != OS_JA,
                Or(surf == SURF_UI_BODY, surf == SURF_UI_DISPLAY),
            ),
            cjk_glyph(ui, w, os_loc, surf) != GLYPH_JA,
        ),
    )
    assert_unsat(
        "P6: sans/serif modes use Inter / Source Serif 4 on entry surfaces",
        lambda ui, w, mode, os_loc, surf: Implies(
            And(surf == SURF_EDITOR, mode != MODE_SYSTEM),
            Or(
                And(mode == MODE_SANS, latin_face(mode, surf) == LATIN_INTER),
                And(mode == MODE_SERIF, latin_face(mode, surf) == LATIN_SOURCE_SERIF),
            ),
        ),
    )
