#!/usr/bin/env python3
"""Z3 SMT verification for BOTH vertical and horizontal layout shifts during
`App.tsx` `.restoring-editor-body` / `StartupEntryPreview` -> live `EntryEditor`
`<motion.textarea>` transition.
"""

import sys
from z3 import And, If, Real, Solver, sat, unsat


def z3_max(a, b):
    return If(a >= b, a, b)


def z3_min(a, b):
    return If(a <= b, a, b)


def check_unsat(name, solver):
    res = solver.check()
    if res != unsat:
        print(f"FAIL {name}: expected unsat, got {res}", file=sys.stderr)
        if res == sat:
            print(solver.model(), file=sys.stderr)
        sys.exit(1)
    print(f"PASS {name} (unsat)")


def check_sat(name, solver):
    res = solver.check()
    if res != sat:
        print(f"FAIL {name}: expected sat, got {res}", file=sys.stderr)
        sys.exit(1)
    print(f"PASS {name} (sat): {solver.model()}")


def main():
    # ── Part 1: Vertical shift ──────────────────────────────────────────────
    wrap_top = Real("wrap_top")
    wrap_h = Real("wrap_h")
    entry_pad_top = Real("entry_pad_top")
    status_h = Real("status_h")

    vbase = And(wrap_top >= 0, wrap_h > 0, entry_pad_top > 0, status_h > 0)

    live_top = wrap_top
    live_text_y = live_top + entry_pad_top
    live_h = wrap_h

    flow_top = wrap_top + status_h
    flow_text_y = flow_top + entry_pad_top
    flow_h = wrap_h - status_h

    s = Solver()
    s.add(vbase, status_h == 20.4, flow_text_y - live_text_y > 0)
    check_sat("counterexample_flow_shifts_1line", s)

    s = Solver()
    s.add(vbase, status_h == 40.8, flow_text_y - live_text_y > 40)
    check_sat("counterexample_flow_shifts_2lines", s)

    s = Solver()
    s.add(vbase, flow_text_y == live_text_y)
    check_unsat("flow_never_zero_shift", s)

    s = Solver()
    s.add(vbase, flow_h >= live_h)
    check_unsat("flow_always_shrinks_textarea_height", s)

    overlay_top = wrap_top
    overlay_text_y = overlay_top + entry_pad_top
    overlay_h = wrap_h

    s = Solver()
    s.add(vbase, overlay_top != live_top)
    check_unsat("overlay_zero_top_shift", s)

    s = Solver()
    s.add(vbase, overlay_text_y != live_text_y)
    check_unsat("overlay_zero_text_shift", s)

    s = Solver()
    s.add(vbase, overlay_h != live_h)
    check_unsat("overlay_zero_height_shift", s)

    # ── Part 2: Horizontal double-inset shift (.restoring-editor-body) ──────
    vp_w = Real("vp_w")
    root_px = Real("root_px")
    content_w = Real("content_w")

    # Mobile (<= 640px): pad_side = 1rem = root_px
    mob_base = And(root_px > 0, vp_w > 4 * root_px, vp_w <= 640)
    mob_live_w = vp_w - 2 * root_px
    mob_buggy_container_w = vp_w - 2 * root_px
    mob_buggy_text_w = mob_buggy_container_w - 2 * root_px

    s = Solver()
    s.add(mob_base, root_px == 16, vp_w == 390, mob_live_w - mob_buggy_text_w == 32)
    check_sat("counterexample_mobile_restoring_double_inset", s)

    s = Solver()
    s.add(mob_base, mob_buggy_text_w >= mob_live_w)
    check_unsat("mobile_buggy_restoring_always_narrower", s)

    # Fixed mobile: .restoring-editor-body excluded from width clamp
    mob_fixed_text_w = vp_w - 2 * root_px
    s = Solver()
    s.add(mob_base, mob_fixed_text_w != mob_live_w)
    check_unsat("mobile_fixed_restoring_zero_horizontal_shift", s)

    # Desktop (>= 641px): pad_side = 2rem = 2*root_px, content_w = 616
    desk_base = And(root_px > 0, content_w == 616, vp_w >= content_w + 4 * root_px)
    desk_live_w = content_w
    desk_buggy_container_w = z3_min(vp_w - 4 * root_px, content_w)
    desk_buggy_pad = z3_max(2 * root_px, (desk_buggy_container_w - content_w) / 2)
    desk_buggy_text_w = desk_buggy_container_w - 2 * desk_buggy_pad

    s = Solver()
    s.add(desk_base, root_px == 16, vp_w == 1200, desk_live_w - desk_buggy_text_w == 64)
    check_sat("counterexample_desktop_restoring_double_inset", s)

    s = Solver()
    s.add(desk_base, desk_buggy_text_w >= desk_live_w)
    check_unsat("desktop_buggy_restoring_always_narrower", s)

    # Fixed desktop: .restoring-editor-body excluded from width clamp
    desk_fixed_pad = z3_max(2 * root_px, (vp_w - content_w) / 2)
    desk_fixed_text_w = vp_w - 2 * desk_fixed_pad
    s = Solver()
    s.add(desk_base, desk_fixed_text_w != desk_live_w)
    check_unsat("desktop_fixed_restoring_zero_horizontal_shift", s)

    print("All StartupPreviewShift Z3 checks passed.")


if __name__ == "__main__":
    main()
