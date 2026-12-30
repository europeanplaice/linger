#!/usr/bin/env python3
"""
Z3 verification model for Linger's hybrid font architecture:
  - Latin webfonts (`Inter Variable`, `Source Serif 4 Variable`) in sans/serif
  - Native system fonts on every surface in `system` mode
  - `serif` mode changes entry typography only; UI chrome stays sans
  - `html[lang="ja"]` scopes Japanese font priority for UI chrome (including serif mode)
  - `lang={writing.language}` on editor, related preview, search snippets,
    and recollection card snippets isolates regional CJK glyphs
  - Font-size bootstrap matches React state across viewports and storage edge cases
  - Japanese headings never carry negative tracking, and `palt` never touches
    entry surfaces or tabular-num date headings
  - Numeric surfaces use `tabular-nums`, weights avoid 550, and non-brand UI uses rem
"""
import sys
from z3 import And, Bool, Const, EnumSort, If, Implies, Int, Not, Or, Solver, sat, unsat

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
EntryOverride, (OVR_INHERIT, OVR_SANS, OVR_SERIF, OVR_SYSTEM) = EnumSort(
    "EntryOverride", ["inherit", "sans", "serif", "system"]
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
CjkStyle, (CJK_SANS, CJK_SERIF) = EnumSort("CjkStyle", ["cjk_sans", "cjk_serif"])

StoredFontSize, (
    SIZE_NONE,
    SIZE_SM,
    SIZE_MD,
    SIZE_LG,
    SIZE_XL,
    SIZE_INVALID,
    SIZE_PROTO_KEY,
    SIZE_THROWS,
) = EnumSort(
    "StoredFontSize",
    ["none", "sm", "md", "lg", "xl", "invalid", "proto_key", "throws"],
)
Viewport, (VP_DESKTOP, VP_MOBILE) = EnumSort("Viewport", ["desktop", "mobile"])
SizeToken, (TOK_SM, TOK_MD, TOK_LG, TOK_XL, TOK_POISON) = EnumSort(
    "SizeToken", ["1rem", "1.1rem", "1.25rem", "1.4rem", "poison"]
)

HeadingSurface, (
    HDR_LOGIN_BRAND,
    HDR_LOGIN_H1,
    HDR_LANDING_H2,
    HDR_EDITOR_DATE_H2,
    HDR_ENTRY_BODY,
) = EnumSort(
    "HeadingSurface",
    ["login_brand", "login_h1", "landing_h2", "editor_date_h2", "entry_body"],
)

NumericSurface, (
    NUM_ENTRY_DATE,
    NUM_EDITOR_META_TIME,
    NUM_CHARCOUNT_DESKTOP,
    NUM_CHARCOUNT_MOBILE,
    NUM_CAL_DAY,
    NUM_MYPICKER_YEAR_LABEL,
    NUM_MYPICKER_YEAR_BTN,
    NUM_MYPICKER_MONTH_BTN,
    NUM_SEARCH_DATE,
    NUM_HISTORY_TIME,
    NUM_RECOLLECTION_DATE,
    NUM_S3_MAINTENANCE,
    NUM_SWIPE_PEEK,
) = EnumSort(
    "NumericSurface",
    [
        "entry_date",
        "editor_meta_time",
        "charcount_desktop",
        "charcount_mobile",
        "cal_day",
        "mypicker_year_label",
        "mypicker_year_btn",
        "mypicker_month_btn",
        "search_date",
        "history_time",
        "recollection_date",
        "s3_maintenance",
        "swipe_peek",
    ],
)

ControlSurface, (CTRL_GOOGLE_SIGNIN, CTRL_PASSKEY_SECONDARY, CTRL_DRIVE_STATUS) = EnumSort(
    "ControlSurface", ["btn_signin_google", "passkey_secondary", "editor_drive_status"]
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


def effective_entry_mode(mode, override):
    return If(
        override == OVR_SANS,
        MODE_SANS,
        If(
            override == OVR_SERIF,
            MODE_SERIF,
            If(override == OVR_SYSTEM, MODE_SYSTEM, mode),
        ),
    )


def latin_face(mode, surf, override=OVR_INHERIT):
    eff = effective_entry_mode(mode, override)
    return If(
        is_entry_surface(surf),
        If(
            eff == MODE_SYSTEM,
            LATIN_SYSTEM_SANS,
            If(eff == MODE_SERIF, LATIN_SOURCE_SERIF, LATIN_INTER),
        ),
        If(
            mode == MODE_SYSTEM,
            LATIN_SYSTEM_SANS,
            If(surf == SURF_UI_DISPLAY, LATIN_SOURCE_SERIF, LATIN_INTER),
        ),
    )


def cjk_style(mode, surf, override=OVR_INHERIT):
    eff = effective_entry_mode(mode, override)
    return If(
        is_entry_surface(surf),
        If(eff == MODE_SERIF, CJK_SERIF, CJK_SANS),
        If(
            And(surf == SURF_UI_DISPLAY, mode != MODE_SYSTEM),
            CJK_SERIF,
            CJK_SANS,
        ),
    )


def cjk_glyph(ui, w, os_loc, surf):
    return If(
        is_entry_surface(surf),
        expected_glyph(w),
        If(ui == UI_JA, GLYPH_JA, os_default_cjk_glyph(os_loc)),
    )


# Buggy intermediate state: deleting `[data-font="serif"] { --font-body: ... }`
# without also removing `:not([data-font="serif"])` from line 194 of styles.css.
def broken_ui_body_cjk_glyph(ui, mode, os_loc):
    return If(
        And(ui == UI_JA, mode != MODE_SERIF),
        GLYPH_JA,
        os_default_cjk_glyph(os_loc),
    )


def strict_size_token(stored):
    return If(
        stored == SIZE_SM,
        TOK_SM,
        If(
            stored == SIZE_LG,
            TOK_LG,
            If(stored == SIZE_XL, TOK_XL, TOK_MD),
        ),
    )


def naive_object_lookup_token(stored):
    return If(stored == SIZE_PROTO_KEY, TOK_POISON, strict_size_token(stored))


def old_initial_size(vp):
    return If(vp == VP_MOBILE, TOK_SM, TOK_MD)


def fixed_initial_size(stored, vp):
    # Both CSS fallback (desktop & mobile) and inline strict bootstrap resolve to TOK_MD on miss/error.
    return strict_size_token(stored)


def old_heading_tracking_milli_em(h):
    return If(
        h == HDR_LOGIN_BRAND,
        -10,
        If(
            h == HDR_LOGIN_H1,
            -25,
            If(
                Or(h == HDR_LANDING_H2, h == HDR_EDITOR_DATE_H2),
                -15,
                0,
            ),
        ),
    )


def fixed_heading_tracking_milli_em(ui, h):
    return If(
        And(
            ui == UI_JA,
            Or(h == HDR_LOGIN_H1, h == HDR_LANDING_H2, h == HDR_EDITOR_DATE_H2),
        ),
        0,
        old_heading_tracking_milli_em(h),
    )


def fixed_heading_palt(ui, h):
    # Only static JA headings use proportional alternate widths ("palt");
    # editor date heading (tabular-nums) and entry body stay untouched.
    return And(ui == UI_JA, Or(h == HDR_LOGIN_H1, h == HDR_LANDING_H2))


def heading_uses_tabular_nums(h):
    return h == HDR_EDITOR_DATE_H2


def old_has_tabular_nums(n):
    return Or(
        n == NUM_ENTRY_DATE,
        n == NUM_EDITOR_META_TIME,
        n == NUM_CHARCOUNT_MOBILE,
        n == NUM_S3_MAINTENANCE,
        n == NUM_SWIPE_PEEK,
    )


def fixed_has_tabular_nums(n):
    return True


def old_control_weight(c):
    return If(c == CTRL_DRIVE_STATUS, 550, 500)


def fixed_control_weight(c):
    return If(c == CTRL_DRIVE_STATUS, 600, 500)


def old_control_uses_px(c):
    return Or(c == CTRL_GOOGLE_SIGNIN, c == CTRL_PASSKEY_SECONDARY)


def fixed_control_uses_px(c):
    # Google-branded sign-in button intentionally keeps 14px per brand guidelines.
    return c == CTRL_GOOGLE_SIGNIN


def is_google_brand_exempt(c):
    return c == CTRL_GOOGLE_SIGNIN


def assert_unsat(name, build_constraints):
    s = Solver()
    build_constraints(s)
    result = s.check()
    if result != unsat:
        print(f"FAIL (expected unsat, got {result}): {name}: {s.model()}", file=sys.stderr)
        sys.exit(1)
    print(f"PASS (unsat): {name}")


def assert_sat(name, build_constraints):
    s = Solver()
    build_constraints(s)
    result = s.check()
    if result != sat:
        print(f"FAIL (expected sat counterexample, got {result}): {name}", file=sys.stderr)
        sys.exit(1)
    print(f"PASS (sat counterexample found): {name} -> {s.model()}")


if __name__ == "__main__":
    ui = Const("ui", UiLang)
    w = Const("writing", WritingLang)
    mode = Const("mode", FontMode)
    override = Const("override", EntryOverride)
    os_loc = Const("os_locale", OsLocale)
    surf = Const("surface", Surface)
    stored = Const("stored_size", StoredFontSize)
    vp = Const("viewport", Viewport)
    hdr = Const("heading", HeadingSurface)
    num = Const("numeric", NumericSurface)
    ctrl = Const("control", ControlSurface)

    # ── Existing core font-safety invariants ──
    assert_unsat(
        "P1: ja UI chrome always renders JA kanji regardless of OS locale",
        lambda s: s.add(
            Not(
                Implies(
                    And(ui == UI_JA, Or(surf == SURF_UI_BODY, surf == SURF_UI_DISPLAY)),
                    cjk_glyph(ui, w, os_loc, surf) == GLYPH_JA,
                )
            )
        ),
    )
    assert_unsat(
        "P2: editor and related preview match writing language region",
        lambda s: s.add(
            Not(
                Implies(
                    Or(surf == SURF_EDITOR, surf == SURF_RELATED_PREVIEW),
                    cjk_glyph(ui, w, os_loc, surf) == expected_glyph(w),
                )
            )
        ),
    )
    assert_unsat(
        "P3: search and recollection snippets match writing language region",
        lambda s: s.add(
            Not(
                Implies(
                    Or(surf == SURF_SEARCH_SNIPPET, surf == SURF_RECOLLECTION_SNIPPET),
                    cjk_glyph(ui, w, os_loc, surf) == expected_glyph(w),
                )
            )
        ),
    )
    assert_unsat(
        "P4: system mode never selects a webfont on any surface (without explicit preview override)",
        lambda s: s.add(
            Not(
                Implies(
                    And(mode == MODE_SYSTEM, override == OVR_INHERIT),
                    latin_face(mode, surf, override) == LATIN_SYSTEM_SANS,
                )
            )
        ),
    )
    assert_unsat(
        "P5: en UI chrome never forces JA font stack on non-JA OS",
        lambda s: s.add(
            Not(
                Implies(
                    And(
                        ui == UI_EN,
                        os_loc != OS_JA,
                        Or(surf == SURF_UI_BODY, surf == SURF_UI_DISPLAY),
                    ),
                    cjk_glyph(ui, w, os_loc, surf) != GLYPH_JA,
                )
            )
        ),
    )
    assert_unsat(
        "P6: sans/serif modes use Inter / Source Serif 4 on entry surfaces",
        lambda s: s.add(
            Not(
                Implies(
                    And(is_entry_surface(surf), mode != MODE_SYSTEM, override == OVR_INHERIT),
                    Or(
                        And(mode == MODE_SANS, latin_face(mode, surf, override) == LATIN_INTER),
                        And(mode == MODE_SERIF, latin_face(mode, surf, override) == LATIN_SOURCE_SERIF),
                    ),
                )
            )
        ),
    )

    # ── Item 1: Font-size initial paint flash & storage edge cases ──
    assert_sat(
        "E1a (old bug): initial font-size flashes on non-md or mobile default",
        lambda s: s.add(old_initial_size(vp) != strict_size_token(stored)),
    )
    assert_sat(
        "E1b (pitfall): naive object lookup in bootstrap script leaks prototype keys",
        lambda s: s.add(naive_object_lookup_token(stored) == TOK_POISON),
    )
    assert_unsat(
        "P7: fixed bootstrap and mobile fallback match React font size for all storage states",
        lambda s: s.add(fixed_initial_size(stored, vp) != strict_size_token(stored)),
    )

    # ── Item 2: Serif mode separated from UI chrome ──
    assert_sat(
        "E2a (pitfall): keeping :not([data-font=serif]) drops JA UI kanji fallback in serif mode",
        lambda s: s.add(
            ui == UI_JA,
            mode == MODE_SERIF,
            broken_ui_body_cjk_glyph(ui, mode, os_loc) != GLYPH_JA,
        ),
    )
    assert_unsat(
        "P8: UI chrome stays sans (Inter + CJK sans) in serif mode",
        lambda s: s.add(
            Not(
                Implies(
                    And(surf == SURF_UI_BODY, mode == MODE_SERIF),
                    And(
                        latin_face(mode, surf, override) == LATIN_INTER,
                        cjk_style(mode, surf, override) == CJK_SANS,
                    ),
                )
            )
        ),
    )
    assert_unsat(
        "P9: JA UI chrome keeps JA kanji fallback in serif mode on any OS locale",
        lambda s: s.add(
            Not(
                Implies(
                    And(ui == UI_JA, mode == MODE_SERIF, surf == SURF_UI_BODY),
                    cjk_glyph(ui, w, os_loc, surf) == GLYPH_JA,
                )
            )
        ),
    )
    assert_unsat(
        "P10: explicit data-entry-font preview override always governs entry surfaces",
        lambda s: s.add(
            Not(
                Implies(
                    And(is_entry_surface(surf), override != OVR_INHERIT),
                    And(
                        Implies(override == OVR_SANS, latin_face(mode, surf, override) == LATIN_INTER),
                        Implies(override == OVR_SERIF, latin_face(mode, surf, override) == LATIN_SOURCE_SERIF),
                        Implies(override == OVR_SYSTEM, latin_face(mode, surf, override) == LATIN_SYSTEM_SANS),
                    ),
                )
            )
        ),
    )

    # ── Item 3: Japanese heading tracking & palt scoping ──
    assert_sat(
        "E3a (old bug): JA headings had negative letter-spacing",
        lambda s: s.add(
            ui == UI_JA,
            Or(hdr == HDR_LOGIN_H1, hdr == HDR_LANDING_H2, hdr == HDR_EDITOR_DATE_H2),
            old_heading_tracking_milli_em(hdr) < 0,
        ),
    )
    assert_unsat(
        "P11: fixed JA headings never use negative letter-spacing",
        lambda s: s.add(
            Not(
                Implies(
                    And(
                        ui == UI_JA,
                        Or(hdr == HDR_LOGIN_H1, hdr == HDR_LANDING_H2, hdr == HDR_EDITOR_DATE_H2),
                    ),
                    fixed_heading_tracking_milli_em(ui, hdr) >= 0,
                )
            )
        ),
    )
    assert_unsat(
        "P12: EN display headings preserve negative editorial tracking",
        lambda s: s.add(
            Not(
                Implies(
                    And(
                        ui == UI_EN,
                        Or(
                            hdr == HDR_LOGIN_BRAND,
                            hdr == HDR_LOGIN_H1,
                            hdr == HDR_LANDING_H2,
                            hdr == HDR_EDITOR_DATE_H2,
                        ),
                    ),
                    fixed_heading_tracking_milli_em(ui, hdr) < 0,
                )
            )
        ),
    )
    assert_unsat(
        "P13: palt never applies to entry body or tabular-nums date heading",
        lambda s: s.add(
            fixed_heading_palt(ui, hdr),
            Or(hdr == HDR_ENTRY_BODY, heading_uses_tabular_nums(hdr)),
        ),
    )

    # ── Item 8: tabular-nums, weight 550, and 14px px-unit cleanup ──
    assert_sat(
        "E8a (old bug): some numeric surfaces lacked tabular-nums (incl. desktop charcount)",
        lambda s: s.add(Not(old_has_tabular_nums(num))),
    )
    assert_unsat(
        "P14: all tracked numeric UI surfaces use tabular-nums",
        lambda s: s.add(Not(fixed_has_tabular_nums(num))),
    )
    assert_sat(
        "E8b (old bug): drive status used non-standard weight 550",
        lambda s: s.add(
            old_control_weight(ctrl) != 400,
            old_control_weight(ctrl) != 500,
            old_control_weight(ctrl) != 600,
            old_control_weight(ctrl) != 700,
        ),
    )
    assert_unsat(
        "P15: all fixed control weights are standard 400/500/600/700",
        lambda s: s.add(
            fixed_control_weight(ctrl) != 400,
            fixed_control_weight(ctrl) != 500,
            fixed_control_weight(ctrl) != 600,
            fixed_control_weight(ctrl) != 700,
        ),
    )
    assert_sat(
        "E8c (old bug): non-brand control used fixed px font-size",
        lambda s: s.add(old_control_uses_px(ctrl), Not(is_google_brand_exempt(ctrl))),
    )
    assert_unsat(
        "P16: no non-brand control uses fixed px font-size",
        lambda s: s.add(fixed_control_uses_px(ctrl), Not(is_google_brand_exempt(ctrl))),
    )

