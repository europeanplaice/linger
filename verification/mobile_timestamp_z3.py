"""Mobile editor model for EntryEditor.tsx and the <=640px rules in styles.css."""
from z3 import And, Bool, Bools, If, Implies, Ints, Not, Or, Reals, Solver, sat, unsat


def check(name, assumptions, claim):
    solver = Solver()
    solver.add(*assumptions)
    if solver.check() != sat:
        raise AssertionError(f"{name}: unreachable preconditions")
    solver.add(Not(claim))
    result = solver.check()
    if result != unsat:
        raise AssertionError(f"{name}: {solver.model() if result == sat else result}")
    print(f"{name}: no counterexample")


mobile, focus, readonly, available, composing, loading = Bools(
    "mobile focus readonly available composing loading")
day, current, length, end = Ints("day current length end")
after_lf = Bool("after_lf")
editing = And(focus, Not(readonly))
clock = Or(Not(mobile), editing)
today = And(mobile, available, day != current, Not(editing))
enabled = And(clock, Not(readonly), Not(composing), Not(loading))
# A pointer press keeps focus (preventFocusSteal). An accepted tap calls
# field.focus() and setRangeText at selectionEnd. Only Today navigates.
next_day = If(today, current, day)
next_focus = Or(focus, enabled)
added = If(enabled, 6 + If(And(end > 0, Not(after_lf)), 1, 0), 0)
check("exclusive actions", [], Not(And(clock, today)))
check("desktop clock independent of focus", [Not(mobile)], And(clock, Not(today)))
check("mobile focus and tap", [mobile, editing, length >= end, end >= 0],
      And(clock, next_focus, next_day == day,
          Implies(Or(composing, loading), added == 0),
          Implies(And(Not(composing), Not(loading)),
                  And(added >= 6, end + added <= length + added))))
check("blur restores navigation", [mobile, Not(focus)],
      And(Not(clock), today == And(day != current, available), added == 0))
check("read-only blocks insertion", [readonly], added == 0)

# Settled layout, CSS pixels. The footer inset rounds to the nearest pixel.
# Measure upward from the viewport bottom, excluding the shared safe area.
keyboard, footer, inset = Reals("keyboard footer inset")
layout = [keyboard >= 0, footer >= 0, inset >= 0,
          inset - footer <= 0.5, footer - inset <= 0.5]
bottom = If(keyboard >= 8, keyboard, 8)
clock_bottom = 12 + inset + bottom
clock_top = clock_bottom + 44
editor_bottom = footer + bottom
text_end = editor_bottom + 60
today_center = inset + bottom + 9 + 17
check("resting gap and action positions", layout,
      And(Implies(keyboard == 0, text_end == footer + 68),
          Implies(keyboard >= 8, text_end - keyboard == footer + 60),
          today_center + 8 == clock_bottom + 22,
          text_end >= today_center + 23))
check("last line clears clock and keyboard", layout,
      And(text_end >= clock_top + 3.5, clock_bottom >= keyboard + footer + 3.5))

# Distances are measured before adding the extra 44px of scroll range.
remaining, content, height = Reals("remaining content height")
check("padding changes do not toggle the end threshold", [],
      (remaining <= 2) == (remaining + 60 - 16 <= 46))
check("short entries and scrolled ends clear both actions", layout + [content >= 0, height > 0],
      editor_bottom + If(content + 60 <= height, height - content, 60) >= clock_top + 3.5)
