"""Editor focus in/out UX design model using Z3.

Compares Linger's current mobile `.editor-meta` visibility rule against
the proposed monotonic latch (`metaPinned`) + urgent/transient split,
and verifies focus-steal / blur-flush invariants.
"""
import z3 as z


def expect_unsat(name, formula):
    s = z.Solver()
    s.add(formula)
    res = s.check()
    print(f"[unsat check] {name}: {res}")
    if res != z.unsat:
        raise RuntimeError(f"Expected unsat for {name}, got {res}: {s.model() if res == z.sat else res}")


def expect_sat(name, formula):
    s = z.Solver()
    s.add(formula)
    res = s.check()
    print(f"[sat witness] {name}: {res}")
    if res != z.sat:
        raise RuntimeError(f"Expected sat for {name}, got {res}")
    print(f"  witness: {s.model()}")


# --- Part 1: Current Linger design counterexample ---
# EntryEditor.tsx:2953:
#   keepMobileMetaVisible = !autoSave || saveAction || saveStatusVisible || !isOnline || statusSaved
# styles.css:6904:
#   metaExpanded = !focused || keepMobileMetaVisible
def current_meta_expanded(focused, auto_save, save_action, save_status_vis, is_online, status_saved):
    keep = z.Or(z.Not(auto_save), save_action, save_status_vis, z.Not(is_online), status_saved)
    return z.Or(z.Not(focused), keep)


auto_save, is_online = z.Bools("auto_save is_online")
act0, act1, act2 = z.Bools("act0 act1 act2")
sv0, sv1, sv2 = z.Bools("sv0 sv1 sv2")
ss0, ss1, ss2 = z.Bools("ss0 ss1 ss2")

m0 = current_meta_expanded(True, auto_save, act0, sv0, is_online, ss0)
m1 = current_meta_expanded(True, auto_save, act1, sv1, is_online, ss1)
m2 = current_meta_expanded(True, auto_save, act2, sv2, is_online, ss2)

# Find a concrete trace during ONE unbroken auto-save online focus session
# where .editor-meta bounces: collapsed -> expanded -> collapsed.
expect_sat(
    "current design bounces collapsed->expanded->collapsed while staying focused",
    z.And(
        auto_save,
        is_online,
        z.Not(act0), z.Not(act1), z.Not(act2),
        z.Not(m0), m1, z.Not(m2),
    ),
)

# --- Part 2: Proposed monotonic latch design ---
def urgent_fn(auto_s, save_act, online, conflict):
    return z.Or(z.Not(auto_s), save_act, z.Not(online), conflict)


def bounded_model_check_new_design():
    # 4-step trace while staying focused across steps 0 -> 1 -> 2 -> 3
    steps = 4
    auto_s = z.Bools([f"n_auto_{i}" for i in range(steps)])
    save_act = z.Bools([f"n_act_{i}" for i in range(steps)])
    trans = z.Bools([f"n_trans_{i}" for i in range(steps)])
    online = z.Bools([f"n_online_{i}" for i in range(steps)])
    conflict = z.Bools([f"n_conf_{i}" for i in range(steps)])

    pinned = [z.Bool(f"n_pinned_{i}") for i in range(steps)]
    expanded = [z.Bool(f"n_exp_{i}") for i in range(steps)]

    constraints = []
    # Step 0 is focusIn
    u0 = urgent_fn(auto_s[0], save_act[0], online[0], conflict[0])
    constraints.append(pinned[0] == u0)
    constraints.append(expanded[0] == pinned[0])

    for i in range(1, steps):
        ui = urgent_fn(auto_s[i], save_act[i], online[i], conflict[i])
        constraints.append(pinned[i] == z.Or(pinned[i - 1], ui))
        constraints.append(expanded[i] == pinned[i])

    # Invariant A: No collapse (true -> false) anywhere in a focus session.
    any_collapse = z.Or([z.And(expanded[i - 1], z.Not(expanded[i])) for i in range(1, steps)])
    expect_unsat(
        "new design never collapses true->false mid-focus",
        z.And(*constraints, any_collapse),
    )

    # Invariant B: Urgent signal is never hidden while focused.
    any_hidden_urgent = z.Or([
        z.And(urgent_fn(auto_s[i], save_act[i], online[i], conflict[i]), z.Not(expanded[i]))
        for i in range(steps)
    ])
    expect_unsat(
        "new design never hides urgent state while focused",
        z.And(*constraints, any_hidden_urgent),
    )

    # Invariant C: Routine transient status alone never expands .editor-meta.
    all_calm = z.And([
        z.And(auto_s[i], online[i], z.Not(save_act[i]), z.Not(conflict[i]))
        for i in range(steps)
    ])
    expect_unsat(
        "new design stays collapsed despite transientStatus churn",
        z.And(*constraints, all_calm, z.Or(*trans), z.Or(*expanded)),
    )

    # Invariant D: Maximum number of height transitions while focused is <= 1.
    transitions = z.Sum([z.If(expanded[i] != expanded[i - 1], 1, 0) for i in range(1, steps)])
    expect_unsat(
        "new design has at most 1 meta height transition per focus session",
        z.And(*constraints, transitions > 1),
    )


bounded_model_check_new_design()

# --- Part 3: Focus-steal / blur-flush rules ---
intent_keep, intent_switch, intent_dismiss = z.Bools("intent_keep intent_switch intent_dismiss")
exactly_one_intent = z.PbEq([(intent_keep, 1), (intent_switch, 1), (intent_dismiss, 1)], 1)
is_composing, is_dirty = z.Bools("is_composing is_dirty")
prevent_steal = intent_keep
blur_flush = z.And(z.Not(prevent_steal), z.Not(is_composing), is_dirty)

expect_unsat(
    "keepEditing never triggers blur flush",
    z.And(exactly_one_intent, intent_keep, blur_flush),
)
expect_unsat(
    "IME composition never triggers blur flush",
    z.And(exactly_one_intent, is_composing, blur_flush),
)
expect_unsat(
    "switch/dismiss with dirty non-composing text always flushes",
    z.And(exactly_one_intent, z.Or(intent_switch, intent_dismiss), z.Not(is_composing), is_dirty, z.Not(blur_flush)),
)

# --- Part 4: Cross-session reset check ---
# Even if session 1 ended pinned (error/offline), focusOut resets the latch
# so a calm session 2 starts collapsed.
p_prev = z.Bool("p_prev")
p_after_blur = z.Bool("p_after_blur")
u_next = z.Bool("u_next")
p_next = z.Bool("p_next")
expect_unsat(
    "previous urgent session cannot leak into next calm focus session",
    z.And(p_prev, p_after_blur == False, p_next == u_next, z.Not(u_next), p_next),
)

# --- Part 5: Header mini save indicator completeness & mutual exclusion ---
ind_focused, ind_pinned, has_fb = z.Bools("ind_focused ind_pinned has_fb")
ind_meta_expanded = z.Or(z.Not(ind_focused), ind_pinned)
ind_header_visible = z.And(ind_focused, z.Not(ind_meta_expanded), has_fb)
expect_unsat(
    "save feedback is never hidden in both meta and header indicator",
    z.And(has_fb, z.Not(ind_meta_expanded), z.Not(ind_header_visible)),
)
expect_unsat(
    "header indicator and expanded meta are never shown simultaneously",
    z.And(ind_meta_expanded, ind_header_visible),
)
print("All Z3 checks passed.")
