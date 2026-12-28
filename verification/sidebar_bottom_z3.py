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
from z3 import And, If, Int, Solver, sat, unsat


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
