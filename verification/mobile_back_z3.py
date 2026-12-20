"""Z3 verification of mobile back navigation vs exit-warning guarantees.

Compares:
1. Current design (0d1bd55): back while focused consumes exitGuard without re-arming.
2. Option 1: re-arm exitGuard inside popstate (vulnerable to Chromium intervention).
3. Option 2: dedicated editorFocus marker pushed on user-activated focusIn,
   cleaned up on blur, never relying on pushState inside popstate.
"""
import z3 as z


def expect_sat(name, formula):
    s = z.Solver()
    s.add(formula)
    res = s.check()
    print(f"[sat witness] {name}: {res}")
    if res != z.sat:
        raise RuntimeError(f"Expected sat for {name}, got {res}")
    print(f"  witness: {s.model()}")


def expect_unsat(name, formula):
    s = z.Solver()
    s.add(formula)
    res = s.check()
    print(f"[unsat check] {name}: {res}")
    if res != z.unsat:
        raise RuntimeError(f"Expected unsat for {name}, got {res}: {s.model() if res == z.sat else res}")


# --- Model 1: Current design (0d1bd55) ---
# Stack depth counters: exit_guard in {0, 1}
g0, g1, g2 = z.Bools("cur_g0 cur_g1 cur_g2")
f0, f1, f2 = z.Bools("cur_f0 cur_f1 cur_f2")
p0, p1, p2 = z.Bools("cur_p0 cur_p1 cur_p2")
e0, e1, e2 = z.Bools("cur_e0 cur_e1 cur_e2")

cur_init = z.And(g0, f0, z.Not(p0), z.Not(e0))
# Back #1: consumes exitGuard, blurs textarea, returns without prompt or re-arm
cur_b1 = z.And(
    g0, f0,
    z.Not(g1), z.Not(f1), z.Not(p1), z.Not(e1),
)
# Back #2: since g1 == False, exit guard does not fire -> exits immediately!
cur_b2 = z.And(
    z.Not(g1),
    z.Not(g2), z.Not(f2), p2 == p1, e2 == True,
)

expect_sat(
    "current design silently exits on 2nd back without warning",
    z.And(cur_init, cur_b1, cur_b2, e2, z.Not(p1), z.Not(p2)),
)

# --- Model 2: Option 1 (re-arm exitGuard inside popstate) ---
# Under Chromium's History Manipulation Intervention, pushState inside popstate
# is ignored when user_activation is False.
ua_in_popstate = z.Bool("ua_in_popstate")
o1_g0, o1_g1, o1_g2 = z.Bools("o1_g0 o1_g1 o1_g2")
o1_f0, o1_f1, o1_f2 = z.Bools("o1_f0 o1_f1 o1_f2")
o1_p0, o1_p1, o1_p2 = z.Bools("o1_p0 o1_p1 o1_p2")
o1_e0, o1_e1, o1_e2 = z.Bools("o1_e0 o1_e1 o1_e2")

o1_init = z.And(o1_g0, o1_f0, z.Not(o1_p0), z.Not(o1_e0))
# Back #1 tries to pushState(exitGuard), succeeds iff ua_in_popstate
o1_b1 = z.And(
    o1_g1 == ua_in_popstate,
    z.Not(o1_f1), z.Not(o1_p1), z.Not(o1_e1),
)
# Back #2 shows prompt iff o1_g1, else exits immediately
o1_b2 = z.And(
    o1_p2 == z.Or(o1_p1, o1_g1),
    o1_e2 == z.Not(o1_g1),
    z.Not(o1_g2), z.Not(o1_f2),
)

expect_sat(
    "option 1 silently exits under Chromium intervention (no userActivation in popstate)",
    z.And(o1_init, o1_b1, o1_b2, o1_e2, z.Not(o1_p1), z.Not(o1_p2)),
)
expect_unsat(
    "option 1 never silently exits IF pushState inside popstate always succeeded",
    z.And(o1_init, ua_in_popstate, o1_b1, o1_b2, o1_e2, z.Not(o1_p1), z.Not(o1_p2)),
)

# --- Model 3: Option 2 (dedicated editorFocus marker pushed on user-activated focusIn) ---
# Encodes exact stack of top markers across 3 consecutive backs with NO pushState in popstate.
# States: 0 = root (unfocused), 1 = exitGuard, 2 = editorFocus (on exitGuard), 3 = sidebar (on exitGuard)
def step_back(top, prompt, exited):
    # Returns (next_top, next_prompt, next_exited)
    next_exited = z.If(exited, True, z.And(top == 0, prompt))
    next_prompt = z.If(exited, prompt,
                       z.If(top == 1, True,
                            z.If(top == 0, True, False)))
    next_top = z.If(exited, top,
                    z.If(top == 3, 1,
                         z.If(top == 2, 1,
                              z.If(top == 1, 0, 0))))
    return next_top, next_prompt, next_exited


def check_option2_bmc(start_top):
    t = [z.Int(f"o2_{start_top}_t{i}") for i in range(4)]
    p = [z.Bool(f"o2_{start_top}_p{i}") for i in range(4)]
    e = [z.Bool(f"o2_{start_top}_e{i}") for i in range(4)]
    warned = [z.Bool(f"o2_{start_top}_w{i}") for i in range(4)]

    c = [t[0] == start_top, p[0] == False, e[0] == False, warned[0] == False]
    for i in range(3):
        nt, np, ne = step_back(t[i], p[i], e[i])
        c += [t[i + 1] == nt, p[i + 1] == np, e[i + 1] == ne]
        c += [warned[i + 1] == z.Or(warned[i], np)]

    # Safety: exiting without having EVER shown the exit prompt is impossible
    any_silent_exit = z.Or([z.And(e[i], z.Not(warned[i])) for i in range(4)])
    expect_unsat(
        f"option 2 (start={start_top}) never exits without prior warning (even with no pushState in popstate)",
        z.And(*c, any_silent_exit),
    )

    # Boundedness: 3 backs from editorFocus or sidebar is enough to actually exit
    if start_top in (2, 3):
        expect_unsat(
            f"option 2 (start={start_top}) exits cleanly on 3rd back after warning",
            z.And(*c, z.Not(e[3])),
        )
        expect_unsat(
            f"option 2 (start={start_top}) does not warn on 1st back and warns on 2nd back",
            z.And(*c, z.Or(p[1], z.Not(p[2]), e[2])),
        )


for start in (0, 1, 2, 3):
    check_option2_bmc(start)

print("All Z3 mobile back checks passed.")
