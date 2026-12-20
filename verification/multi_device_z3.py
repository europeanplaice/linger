"""Serialized atomic writes. Model a lost acknowledgement, disconnect and replay."""
from z3 import And, If, Ints, Or, Solver, sat, unsat

a, b, x, y, online = Ints("a b x y online")
s = Solver()
s.add(a != b, x != y, a > 0, b > 0)


def submit(state, connected, op, text):
    body, ids = state
    write = And(connected, *[op != seen for seen in ids])
    return If(write, text, body), [If(write, n, old) for n, old in zip([op] + ids, ids)]


def check(predicate, expected):
    s.push()
    s.add(predicate)
    result = s.check()
    s.pop()
    if result != expected:
        raise AssertionError((result, expected))
    print(result)


initial = (0, [0] * 24)
first = submit(initial, True, a, x)
other = submit(first, True, b, y)
retry = submit(other, online == 1, a, x)
check(Or(retry[0] != y, retry[1][0] != b, retry[1][1] != a), unsat)
check(submit(other, True, a + b, x)[0] == x, sat)
# Compare a suffix-only guard with a whole-line interior guard.
l, m, r = Ints("left middle right")
s.add(l != m, r != m)
check(m != r, sat)
check(And(*[m != line for line in [l, m, r]]), unsat)

# The 25th write evicts A. Even if notifications were missed, the old
# base cannot be in range for an automatic retry.
base, commit, current, later = Ints("base commit current later")
s.add(base >= 0, commit > base, later >= 24, current >= commit + later)
check(current - base <= 24, unsat)
