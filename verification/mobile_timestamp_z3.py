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
rem, keyboard, footer, inset = Reals("rem keyboard footer inset")
layout = [rem >= 1, keyboard >= 0, footer >= 0, inset >= 0,
          inset - footer <= 0.5, footer - inset <= 0.5]
clock_bottom = rem + 4 + inset + keyboard
clock_top = clock_bottom + 44
editor_bottom = rem + footer + keyboard
text_end = editor_bottom + 52
today_center = rem + inset + keyboard + 9 + 17
check("constant visible clearance and aligned actions", layout,
      And(text_end - keyboard == rem + footer + 52,
          today_center == clock_bottom + 22,
          text_end >= today_center + 23))
check("last line clears clock and keyboard", layout,
      And(text_end >= clock_top + 3.5, clock_bottom >= keyboard + footer + rem + 3.5))
