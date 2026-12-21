"""Check insertion offsets (UTF-16 units) and 24-hour time encoding."""
from z3 import And, Bool, If, Ints, Not, Solver, unsat

length, start, end, hour, minute = Ints("length start end hour minute")
after_lf = Bool("after_lf")
solver = Solver()
solver.add(0 <= start, start <= end, end <= length,
           0 <= hour, hour < 24, 0 <= minute, minute < 60)
gap = If(And(end > 0, Not(after_lf)), 1, 0)
caret = end + gap + 6
size = length + gap + 6
digits = [hour / 10, hour % 10, minute / 10, minute % 10]
solver.add(Not(And(
    gap == If(end == 0, 0, If(after_lf, 0, 1)),
    caret > start, caret <= size, size - caret == length - end,
    (caret == size) == (end == length),
    *[And(0 <= digit, digit <= 9) for digit in digits],
    600 * digits[0] + 60 * digits[1] + 10 * digits[2] + digits[3] == hour * 60 + minute,
)))
result = solver.check()
if result != unsat:
    raise AssertionError(str(result) + ": " + solver.sexpr())
