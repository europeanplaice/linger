"""Run with python3 after installing z3-solver. Models staging 2f5f9eb."""
import z3 as z


def check(label, constraints, expected, **fields):
    solver = z.Solver()
    solver.add(*constraints)
    result = solver.check()
    if result != expected:
        raise RuntimeError(f"{label}: expected {expected}, got {result}")
    model = solver.model() if result == z.sat else None
    print(label, result, {k: str(model.eval(v)) for k, v in fields.items()} if model else "")


print("Z3", z.get_version_string())
# useDiary.search: candidate initially had no cached body. Between request
# and response another read can fill that slot. Tag bodies by (file, version).
f, v, incoming, rev = z.Ints("f v incoming rev")
filled = z.Bool("filled")
domain = [f > 0, v > 0, incoming > 0, rev > 0]
same = z.And(f == incoming, v == rev)


def bad(write):
    # Initially consistent. A write replaces only the body, not its metadata.
    bf = z.If(write, incoming, f)
    bv = z.If(write, rev, v)
    return z.Or(bf != f, bv != v)


for label, case in [
    ("late search", z.And(filled, f == incoming, rev < v)),
    ("stale listing", z.And(z.Not(filled), f == incoming, rev > v)),
    ("different file, equal version", z.And(f != incoming, v == rev, z.Not(filled))),
]:
    check(label, domain + [case, bad(True)], z.sat, file=f, version=v, body_file=incoming, body_rev=rev)
check("version-only guard", domain + [bad(z.And(z.Not(filled), v == rev))], z.sat, file=f, body_file=incoming)
check("identity + version guard", domain + [bad(z.And(z.Not(filled), same))], z.unsat)

# mergeAppends: one local line, nonempty remote additions, no trailing LF.
# If the first line matches, the local prefix is already present.
x, y = z.Ints("x y")
local, remote = z.Unit(x), z.Unit(y)


def merge(r):
    return z.If(r[0] == x, r, z.Concat(r, local))


once = merge(remote)
twice = merge(once)
check("append replay", [once != twice], z.sat, local=x, remote=y, once=once, twice=twice)
check("all distinct single lines duplicate", [x != y, once == twice], z.unsat)

# extractBestSnippet: two distinct, single-unit matches, no snapping or
# surrogate boundaries. A tie keeps the first window. The second window
# scores only the second hit and cannot beat the first.
a, gap = z.Ints("first gap")
b = a + gap
start = z.If(a >= 35, a - 35, 0)
fits = [a >= 0, gap > 0, gap < 120]
miss = b >= start + 120
check("snippet", fits + [miss], z.sat, first=a, second=b, window=start)
check("exact omission condition", fits + [z.Xor(miss, z.And(gap >= 85, b >= 120))], z.unsat)
adjusted = z.If(miss, b - 119, start)
check("adjusted window", fits + [z.Or(adjusted > a, adjusted < 0, b >= adjusted + 120)], z.unsat)

# After removing shared lines, check an arbitrary nonempty local block.
l, r = z.Consts("tail prior", z.SeqSort(z.IntSort()))


def needs_review(a, b):
    return z.Or(z.And(z.Length(a) < z.Length(b), z.SuffixOf(a, b)),
                z.And(z.Length(b) < z.Length(a), z.SuffixOf(b, a)))


joined = z.Concat(r, l)
check("ambiguous append bypasses review", [z.Length(l) > 0, z.Length(r) > 0,
      z.Or(z.Not(needs_review(l, joined)), z.Not(needs_review(joined, l)))], z.unsat)
snapped = z.Int("snapped")
check("safe sentence snap", fits + [snapped >= 0, snapped >= b + 1 - 120, snapped <= a,
                                    z.Or(snapped > a, b >= snapped + 120)], z.unsat)
