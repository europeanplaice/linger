#!/usr/bin/env python3
"""Z3 SMT verification for Linger's desktop centered editor column and
right-edge scrollbar CSS rules (`src/styles.css`).

All coordinates use exact real arithmetic (CSS pixels).
"""

import sys
from z3 import And, Real, Solver, sat, unsat


def z3_min(a, b):
    from z3 import If
    return If(a <= b, a, b)


def z3_max(a, b):
    from z3 import If
    return If(a >= b, a, b)


def model_vars():
    main_w = Real("main_w")
    root_px = Real("root_px")
    content_w = Real("content_w")
    sb_w = Real("sb_w")  # classic scrollbar width (0 for overlay scrollbars)
    gutter = 2 * root_px

    bar_w = z3_min(main_w - 2 * gutter, content_w)
    bar_left = (main_w - bar_w) / 2
    bar_right = bar_left + bar_w

    # Full-width scroll items with overlay scrollbar (sb_w = 0):
    scroll_pad = z3_max(gutter, (main_w - content_w) / 2)
    scroll_left = scroll_pad
    scroll_right = main_w - scroll_pad

    # Same rule with classic (non-overlay) scrollbar reserving sb_w inside textarea:
    inner_w = main_w - sb_w
    scroll_pad_sb = z3_max(gutter, (inner_w - content_w) / 2)
    scroll_left_sb = scroll_pad_sb

    return {
        "main_w": main_w,
        "root_px": root_px,
        "content_w": content_w,
        "sb_w": sb_w,
        "gutter": gutter,
        "bar_w": bar_w,
        "bar_left": bar_left,
        "bar_right": bar_right,
        "scroll_left": scroll_left,
        "scroll_right": scroll_right,
        "scroll_left_sb": scroll_left_sb,
    }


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
    v = model_vars()
    base = And(
        v["root_px"] > 0,
        v["content_w"] == 616,
        v["main_w"] > 2 * v["gutter"],
        v["main_w"] >= 641,
    )

    # 1. Counterexample: unpadded .startup-entry-preview > p snaps left of textarea
    s = Solver()
    s.add(base, v["main_w"] == 1000, v["root_px"] == 16, 0 < v["scroll_left"])
    check_sat("counterexample_unpadded_startup_preview", s)

    # 2. Counterexample: padded .editor-meta pushes metaRight > 2px past saveRight
    s = Solver()
    s.add(base, v["root_px"] == 16, (v["bar_right"] + v["gutter"]) - v["bar_right"] > 2)
    check_sat("counterexample_padded_meta_bar", s)

    # 3. Left edge alignment (overlay scrollbar): bar_left == scroll_left always
    s = Solver()
    s.add(base, v["bar_left"] != v["scroll_left"])
    check_unsat("left_edges_match", s)

    # 4. Right edge alignment (overlay scrollbar): bar_right == scroll_right always
    s = Solver()
    s.add(base, v["bar_right"] != v["scroll_right"])
    check_unsat("right_edges_match", s)

    # 5. Wide desktop locks reading measure to exactly 616px
    s = Solver()
    s.add(
        base,
        v["main_w"] >= v["content_w"] + 2 * v["gutter"],
        (v["scroll_right"] - v["scroll_left"]) != v["content_w"],
    )
    check_unsat("wide_desktop_locks_content_width", s)

    # 6. Narrow desktop preserves exact 2rem side gutters
    s = Solver()
    s.add(
        base,
        v["main_w"] < v["content_w"] + 2 * v["gutter"],
        v["scroll_left"] != v["gutter"],
    )
    check_unsat("narrow_desktop_preserves_gutters", s)

    # 7. Classic thin scrollbar shift bound: |scroll_left_sb - bar_left| <= sb_w / 2
    s = Solver()
    s.add(
        base,
        v["sb_w"] >= 0,
        v["sb_w"] <= 16,
        v["main_w"] - v["sb_w"] >= v["content_w"] + 2 * v["gutter"],
        And(
            v["scroll_left_sb"] - v["bar_left"] > v["sb_w"] / 2,
        ),
    )
    check_unsat("classic_scrollbar_shift_upper_bound", s)

    s = Solver()
    s.add(
        base,
        v["sb_w"] >= 0,
        v["sb_w"] <= 16,
        v["main_w"] - v["sb_w"] >= v["content_w"] + 2 * v["gutter"],
        v["bar_left"] - v["scroll_left_sb"] > v["sb_w"] / 2,
    )
    check_unsat("classic_scrollbar_shift_lower_bound", s)

    print("All DesktopEditorColumn Z3 checks passed.")


if __name__ == "__main__":
    main()
