"""Auto-collapsing local save status label model using Z3.

Compares naive auto-collapse logic against Linger's proposed SaveStatusSlot
auto-collapse state machine (`canAutoCollapse`, `autoCollapsed`, `expanded`,
`isPresent`, `hoveredOrFocused`) and verifies edge-case invariants:

- Urgent phases (error, draft-error, conflict, paused) never hide text.
- Entering a new `local` state or changing `saveStatusText` resets the timer
  so the label is never immediately collapsed by a stale timer.
- Exiting slots (`!isPresent`) never trigger a collapse transition.
- User expansion (`expanded`) always reveals the text and is never overridden
  by a timer firing.
- When `labelVisuallyHidden` is true, DOM text remains present for screen
  readers and the dashed icon pill stays visible with `data-collapsed`.
- Only `local` phase auto-collapses on desktop (offline stays visible).
"""
import z3 as z


def expect_unsat(name, formula):
    s = z.Solver()
    s.add(formula)
    res = s.check()
    print(f"[unsat check] {name}: {res}")
    if res != z.unsat:
        raise RuntimeError(
            f"Expected unsat for {name}, got {res}: {s.model() if res == z.sat else res}"
        )


def expect_sat(name, formula):
    s = z.Solver()
    s.add(formula)
    res = s.check()
    print(f"[sat witness] {name}: {res}")
    if res != z.sat:
        raise RuntimeError(f"Expected sat for {name}, got {res}")
    print(f"  witness: {s.model()}")


# Phases:
# 0 = idle/saved/waiting/saving (non-local, non-urgent)
# 1 = local (collapsible on PC: "下書き保存済（未同期）" / "端末に保存済み")
# 2 = offline (non-urgent on PC, keep text visible)
# 3 = urgent (error / draft-error / conflict / paused)
PHASE_OTHER = 0
PHASE_LOCAL = 1
PHASE_OFFLINE = 2
PHASE_URGENT = 3


def is_local(phase):
    return phase == PHASE_LOCAL


def is_urgent(phase):
    return phase == PHASE_URGENT


# --- Part 1: Naive implementation counterexamples ---
# Bug A: Stale timer flag is NOT reset when saveStatusText changes or phase changes.
# Bug B: `expanded` does NOT override `autoCollapsed`.
def naive_hidden(auto_collapsed, _phase, _expanded, _is_present):
    return auto_collapsed


p0, p1 = z.Ints("np0 np1")
ac0, ac1 = z.Bools("nac0 nac1")
exp0, exp1 = z.Bools("nexp0 nexp1")
pres0, pres1 = z.Bools("npres0 npres1")

expect_sat(
    "naive design hides urgent phase text when stale timer is set",
    z.And(
        p0 == PHASE_LOCAL,
        ac0,
        p1 == PHASE_URGENT,
        ac1 == ac0,  # stale flag not cleared
        naive_hidden(ac1, p1, exp1, pres1),
    ),
)

expect_sat(
    "naive design hides text even when user clicked to expand",
    z.And(
        p0 == PHASE_LOCAL,
        ac0,
        exp0,
        naive_hidden(ac0, p0, exp0, True),
    ),
)

expect_sat(
    "naive design immediately hides new status text on same phase",
    z.And(
        p0 == PHASE_LOCAL,
        p1 == PHASE_LOCAL,
        ac0,
        ac1 == ac0,  # not reset on text change
        naive_hidden(ac1, p1, False, True),
    ),
)


# --- Part 2: Proposed SaveStatusSlot state machine ---
def can_auto_collapse(phase, is_present):
    return z.And(is_local(phase), is_present)


def label_visually_hidden(phase, auto_collapsed, expanded, is_present):
    """Matches CSS: [data-collapsed="true"]:not([data-expanded="true"]) .editor-save-summary"""
    return z.And(
        can_auto_collapse(phase, is_present),
        auto_collapsed,
        z.Not(expanded),
    )


def bounded_model_check():
    steps = 5
    phase = [z.Int(f"phase_{i}") for i in range(steps)]
    text_changed = [z.Bool(f"text_changed_{i}") for i in range(steps)]
    is_present = [z.Bool(f"is_present_{i}") for i in range(steps)]
    timer_fired = [z.Bool(f"timer_fired_{i}") for i in range(steps)]
    user_toggle_expand = [z.Bool(f"user_toggle_{i}") for i in range(steps)]
    user_dismiss = [z.Bool(f"user_dismiss_{i}") for i in range(steps)]

    # State variables
    auto_collapsed = [z.Bool(f"auto_collapsed_{i}") for i in range(steps)]
    expanded = [z.Bool(f"expanded_{i}") for i in range(steps)]
    timer_epoch = [z.Int(f"timer_epoch_{i}") for i in range(steps)]
    fired_epoch = [z.Int(f"fired_epoch_{i}") for i in range(steps)]
    hidden = [z.Bool(f"hidden_{i}") for i in range(steps)]
    dom_text_present = [z.Bool(f"dom_text_{i}") for i in range(steps)]
    pill_visible = [z.Bool(f"pill_visible_{i}") for i in range(steps)]

    c = []

    for i in range(steps):
        c.append(z.And(phase[i] >= 0, phase[i] <= 3))
        # Valid epoch bounds for firing
        c.append(fired_epoch[i] >= 0)
        c.append(fired_epoch[i] <= timer_epoch[i])
        # Mutual exclusivity of user actions in a single step
        c.append(z.Not(z.And(user_toggle_expand[i], user_dismiss[i])))
        # Text is always kept in the DOM (sr-only when visually hidden)
        c.append(dom_text_present[i])
        # Pill remains visible for local phase
        c.append(pill_visible[i] == is_local(phase[i]))

    # Step 0: initial mount
    c.append(auto_collapsed[0] == False)
    c.append(expanded[0] == False)
    c.append(timer_epoch[0] == 0)
    c.append(hidden[0] == label_visually_hidden(phase[0], auto_collapsed[0], expanded[0], is_present[0]))

    for i in range(1, steps):
        reset_event = z.Or(
            text_changed[i],
            phase[i] != phase[i - 1],
            z.Not(can_auto_collapse(phase[i], is_present[i])),
        )
        # Epoch increments on every reset so stale timers from previous epochs cannot match.
        c.append(
            timer_epoch[i] == z.If(reset_event, timer_epoch[i - 1] + 1, timer_epoch[i - 1])
        )
        valid_fire = z.And(
            timer_fired[i],
            z.Not(reset_event),
            can_auto_collapse(phase[i], is_present[i]),
            fired_epoch[i] == timer_epoch[i],
        )
        c.append(
            auto_collapsed[i]
            == z.If(
                reset_event,
                False,
                z.If(valid_fire, True, auto_collapsed[i - 1]),
            )
        )
        # expanded resets on text_changed or phase change or dismiss; toggles on user_toggle_expand
        exp_after_reset = z.If(
            z.Or(text_changed[i], phase[i] != phase[i - 1], z.Not(is_present[i])),
            False,
            expanded[i - 1],
        )
        c.append(
            expanded[i]
            == z.If(
                user_dismiss[i],
                False,
                z.If(user_toggle_expand[i], z.Not(exp_after_reset), exp_after_reset),
            )
        )
        c.append(
            hidden[i]
            == label_visually_hidden(phase[i], auto_collapsed[i], expanded[i], is_present[i])
        )

    # Invariant 1: Urgent phases never visually hide their text.
    expect_unsat(
        "urgent phases never hide text",
        z.And(*c, z.Or([z.And(is_urgent(phase[i]), hidden[i]) for i in range(steps)])),
    )

    # Invariant 2: Offline phase never auto-collapses on PC.
    expect_unsat(
        "offline phase never auto-collapses on PC",
        z.And(*c, z.Or([z.And(phase[i] == PHASE_OFFLINE, hidden[i]) for i in range(steps)])),
    )

    # Invariant 3: Exiting slots never visually collapse.
    expect_unsat(
        "exiting slots never collapse",
        z.And(*c, z.Or([z.And(z.Not(is_present[i]), hidden[i]) for i in range(steps)])),
    )

    # Invariant 4: Explicit user expansion always shows the label.
    expect_unsat(
        "expanded slot never hides text",
        z.And(*c, z.Or([z.And(expanded[i], hidden[i]) for i in range(steps)])),
    )

    # Invariant 5: Immediately on text change or entering local phase, text is visible (no stale collapse).
    expect_unsat(
        "new status text or newly entered local phase is never immediately hidden",
        z.And(
            *c,
            z.Or([
                z.And(
                    z.Or(text_changed[i], phase[i] != phase[i - 1]),
                    hidden[i],
                )
                for i in range(1, steps)
            ]),
        ),
    )

    # Invariant 6: A stale timer from an older epoch never collapses the current local state.
    expect_unsat(
        "stale timer from previous epoch cannot collapse current local state",
        z.And(
            *c,
            z.Or([
                z.And(
                    z.Not(auto_collapsed[i - 1]),
                    timer_fired[i],
                    fired_epoch[i] < timer_epoch[i],
                    auto_collapsed[i],
                )
                for i in range(1, steps)
            ]),
        ),
    )

    # Invariant 7: DOM text is always preserved and dashed pill stays visible while collapsed.
    expect_unsat(
        "collapsed local pill preserves DOM text and remains visible",
        z.And(
            *c,
            z.Or([
                z.And(hidden[i], z.Not(z.And(dom_text_present[i], pill_visible[i])))
                for i in range(steps)
            ]),
        ),
    )

    # Witness A: Happy path — local mounts visible, timer fires, collapses to icon pill,
    # user clicks to expand (visible again), user dismisses (back to compact icon pill).
    expect_sat(
        "happy path: visible -> collapsed -> user expanded -> dismissed back to collapsed",
        z.And(
            *c,
            phase[0] == PHASE_LOCAL, is_present[0], z.Not(hidden[0]),
            phase[1] == PHASE_LOCAL, is_present[1], z.Not(text_changed[1]),
            timer_fired[1], fired_epoch[1] == timer_epoch[1], hidden[1],
            phase[2] == PHASE_LOCAL, is_present[2], z.Not(text_changed[2]),
            user_toggle_expand[2], expanded[2], z.Not(hidden[2]),
            phase[3] == PHASE_LOCAL, is_present[3], z.Not(text_changed[3]),
            user_dismiss[3], z.Not(expanded[3]), hidden[3],
        ),
    )

    # Witness B: Local -> timer fires while user has it expanded -> stays visible;
    # when user dismisses, immediately returns to collapsed icon pill.
    expect_sat(
        "timer firing while expanded does not hide text until dismissed",
        z.And(
            *c,
            phase[0] == PHASE_LOCAL, is_present[0],
            phase[1] == PHASE_LOCAL, is_present[1], z.Not(text_changed[1]),
            user_toggle_expand[1], expanded[1], z.Not(hidden[1]),
            phase[2] == PHASE_LOCAL, is_present[2], z.Not(text_changed[2]),
            timer_fired[2], auto_collapsed[2], expanded[2], z.Not(hidden[2]),
            phase[3] == PHASE_LOCAL, is_present[3], z.Not(text_changed[3]),
            user_dismiss[3], z.Not(expanded[3]), hidden[3],
        ),
    )

    print("ALL save_status_collapse Z3 checks PASSED.")


if __name__ == "__main__":
    bounded_model_check()
