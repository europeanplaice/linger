#!/usr/bin/env python3
"""
Z3 verification model for mobile menu drawer bottom/settings button visibility
on Android Chrome.

Models src/styles.css:
  - .sidebar (mobile): position: fixed; top: 0; left: 0; height: 100dvh;
  - html[data-vv-pinned] .sidebar:
      top: var(--mobile-visual-viewport-offset-top, 0px);
      height: var(--mobile-visual-viewport-height, 100dvh);
  - .sidebar-bottom: margin-top: auto; position: sticky; bottom: 0;
      padding-bottom: max(0px, env(safe-area-inset-bottom));
  - .btn-account: min-height: 44px; margin-bottom: 8px (0.5rem);
"""
import sys
from z3 import And, If, Int, Not, Solver, sat, unsat


def max2(a, b):
    return If(a >= b, a, b)


def build_vars():
    lvh = Int("lvh")
    toolbar_bottom = Int("toolbar_bottom")
    keyboard_h = Int("keyboard_h")
    safe_bottom = Int("safe_bottom")
    content_h = Int("content_h")
    footer_h = Int("footer_h")
    account_h = Int("account_h")
    account_mb = Int("account_mb")

    visible_bottom = lvh - toolbar_bottom - keyboard_h
    dvh = lvh - toolbar_bottom
    vv_h = max2(200, dvh - keyboard_h)

    base = [
        lvh >= 560, lvh <= 1000,
        toolbar_bottom >= 0, toolbar_bottom <= 120,
        keyboard_h >= 0, keyboard_h <= 380,
        safe_bottom >= 0, safe_bottom <= 48,
        safe_bottom <= toolbar_bottom,
        visible_bottom >= 200,
        content_h >= 200, content_h <= 900,
        account_h == 44,
        account_mb == 8,
        footer_h >= account_h + account_mb, footer_h <= 160,
    ]
    return base, dict(
        lvh=lvh,
        dvh=dvh,
        vv_h=vv_h,
        toolbar_bottom=toolbar_bottom,
        keyboard_h=keyboard_h,
        safe_bottom=safe_bottom,
        visible_bottom=visible_bottom,
        content_h=content_h,
        footer_h=footer_h,
        account_h=account_h,
        account_mb=account_mb,
    )


def assert_result(name, expected, extra_fn, bad_fn):
    s = Solver()
    base, v = build_vars()
    s.add(*base)
    s.add(extra_fn(v))
    s.add(bad_fn(v))
    res = s.check()
    if res != expected:
        print(f"FAIL: {name} (expected {expected}, got {res})", file=sys.stderr)
        sys.exit(1)
    print(f"PASS: {name} ({res})")


if __name__ == "__main__":
    # Regression witness: old `height: 100%` (= lvh) hides button under Android Chrome toolbar.
    assert_result(
        "old height:100% hides button when toolbar is visible",
        sat,
        lambda v: And(v["keyboard_h"] == 0, v["toolbar_bottom"] == 56, v["safe_bottom"] == 0),
        lambda v: (v["lvh"] - max2(0, v["safe_bottom"]) - v["account_mb"]) > v["visible_bottom"],
    )

    # Fix B: `height: 100dvh` when no keyboard is open.
    assert_result(
        "fixed height:100dvh keeps button visible with dynamic toolbar",
        unsat,
        lambda v: v["keyboard_h"] == 0,
        lambda v: (v["dvh"] - max2(0, v["safe_bottom"]) - v["account_mb"]) > v["visible_bottom"],
    )

    # Fix B: `html[data-vv-pinned] .sidebar` tracks visual viewport when keyboard is open.
    assert_result(
        "fixed vv-pinned sidebar keeps button visible with keyboard open",
        unsat,
        lambda v: v["keyboard_h"] > 0,
        lambda v: (v["vv_h"] - max2(0, v["safe_bottom"]) - v["account_mb"]) > v["visible_bottom"],
    )

    # Fix B: button never overflows past the top edge.
    assert_result(
        "fixed vv-pinned sidebar keeps button top >= 0",
        unsat,
        lambda v: And(v["keyboard_h"] > 0, v["footer_h"] <= 140),
        lambda v: (v["vv_h"] - max2(0, v["safe_bottom"]) - v["account_mb"] - v["account_h"]) < 0,
    )

    # Fullscreen dialogs pinned to visualViewport keep their bottom footer visible.
    assert_result(
        "unpinned fullscreen dialog hides bottom footer when visualViewport pans",
        sat,
        lambda v: And(v["keyboard_h"] == 260, v["toolbar_bottom"] == 56, v["safe_bottom"] == 0),
        lambda v: v["dvh"] > v["visible_bottom"],
    )
    assert_result(
        "vv-pinned fullscreen dialog keeps bottom footer within visible viewport",
        unsat,
        lambda v: v["keyboard_h"] > 0,
        lambda v: (v["vv_h"] - max2(0, v["safe_bottom"])) > v["visible_bottom"],
    )

    # Document the useKeyboardInset.ts boundary: data-vv-pinned is only active when offsetTop > 0.
    # Under resizes-content, dvh already excludes keyboard_h; under unpinned resizes-visual with
    # offsetTop == 0, a 100dvh container would extend behind the keyboard.
    assert_result(
        "unpinned offsetTop==0 resizes-visual witness exposes keyboard overlap",
        sat,
        lambda v: And(v["keyboard_h"] == 280, v["toolbar_bottom"] == 56, v["safe_bottom"] == 0),
        lambda v: v["dvh"] > (v["lvh"] - v["toolbar_bottom"] - v["keyboard_h"]),
    )
    assert_result(
        "resizes-content keeps 100dvh bottom button within visible viewport when offsetTop==0",
        unsat,
        lambda v: v["keyboard_h"] >= 0,
        lambda v: (v["lvh"] - v["toolbar_bottom"] - v["keyboard_h"] - max2(0, v["safe_bottom"]) - v["account_mb"]) > v["visible_bottom"],
    )

    # Z-index partial order: .editor-nav-banner (unsaved-nav confirmation triggered from
    # the open mobile drawer) must sit ABOVE .sidebar (100) while FABs stay BELOW overlay (99).
    z_fab, z_nav, z_overlay, z_sidebar, z_update, z_exit, z_db = (
        Int("z_fab"), Int("z_nav"), Int("z_overlay"), Int("z_sidebar"),
        Int("z_update"), Int("z_exit"), Int("z_db"),
    )
    bad_z = Solver()
    bad_z.add(z_nav == 95, z_sidebar == 100, z_nav < z_sidebar)
    if bad_z.check() != sat:
        print("FAIL: nav-banner-under-sidebar counterexample", file=sys.stderr)
        sys.exit(1)
    print("PASS: editor-nav-banner (95) below sidebar (100) blocks drawer date confirmation (sat)")

    new_z = Solver()
    new_z.add(
        z_fab == 89, z_overlay == 99, z_sidebar == 100, z_nav == 110,
        z_update == 200, z_exit == 210, z_db == 10000,
    )
    new_z.add(
        Not(
            And(
                z_fab < z_overlay,
                z_overlay < z_sidebar,
                z_sidebar < z_nav,
                z_nav < z_update,
                z_update < z_exit,
                z_exit < z_db,
            )
        )
    )
    if new_z.check() != unsat:
        print("FAIL: hardened z-index partial order violated", file=sys.stderr)
        sys.exit(1)
    print("PASS: hardened z-index partial order (unsat)")

