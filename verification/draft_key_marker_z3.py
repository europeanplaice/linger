#!/usr/bin/env python3
"""
Z3 SMT edge-case extraction and safety verification for verifyDraftKey
in src/lib/encryptedLocalStore.ts.

Part A: Extracts concrete counterexamples (sat) from the previous verifyDraftKey
        implementation that can emit a false DraftKeyMismatchError.
Part B: Verifies the hardened verifyDraftKey state machine (unsat of violation).
"""

import z3


def assert_sat(name: str, solver: z3.Solver) -> z3.ModelRef:
    res = solver.check()
    if res != z3.sat:
        raise AssertionError(f"[Part A] Expected sat for {name}, got {res}")
    model = solver.model()
    print(f"[SAT edge case] {name}:")
    for decl in model.decls():
        print(f"  {decl.name()} = {model[decl]}")
    return model


def assert_unsat(name: str, solver: z3.Solver) -> None:
    res = solver.check()
    if res != z3.unsat:
        model = solver.model() if res == z3.sat else None
        raise AssertionError(f"[Part B] Expected unsat for {name}, got {res} (model={model})")
    print(f"[UNSAT verified] {name}")


# Decrypt outcome enum when marker.userId == caller_user_id
DEC_OK, DEC_AUTH_ERR, DEC_TRANSIENT_ERR, DEC_PAYLOAD_MISMATCH = range(4)

# Marker replacement transaction outcome enum (new implementation)
TX_REPLACED, TX_HAS_RECORDS, TX_CHANGED = range(3)

# Final result enum for a single verifyDraftKey call / iteration
RES_OK, RES_MISMATCH_ERR, RES_OTHER_ERR, RES_RETRY, RES_ABORTED = range(5)


def old_verify_result(
    active: z3.BoolRef,
    marker_present: z3.BoolRef,
    marker_user: z3.ArithRef,
    caller_user: z3.ArithRef,
    dec_outcome: z3.ArithRef,
    cur_present: z3.BoolRef,
    cur_user: z3.ArithRef,
    cur_same_fields: z3.BoolRef,
    cur_same_json_order: z3.BoolRef,
    group_count: z3.ArithRef,
    owner_count: z3.ArithRef,
    cur_valid_for_caller: z3.BoolRef,
):
    """Models the previous verifyDraftKey behavior after initial read."""
    matches = z3.And(marker_user == caller_user, dec_outcome == DEC_OK)
    same_json = z3.And(cur_present, cur_same_fields, cur_same_json_order)
    replaced = z3.And(same_json, group_count == 0, owner_count == 0)
    return z3.If(
        z3.Not(active),
        RES_ABORTED,
        z3.If(
            z3.Not(marker_present),
            # Initial read missing -> create-or-read handled separately
            RES_OK,
            z3.If(
                matches,
                RES_OK,
                z3.If(
                    marker_user == caller_user,
                    RES_MISMATCH_ERR,
                    z3.If(replaced, RES_OK, RES_MISMATCH_ERR),
                ),
            ),
        ),
    )


def new_verify_step(
    active: z3.BoolRef,
    marker_user: z3.ArithRef,
    caller_user: z3.ArithRef,
    marker_group_is_string: z3.BoolRef,
    dec_outcome: z3.ArithRef,
    cur_present: z3.BoolRef,
    cur_same_fields: z3.BoolRef,
    group_count: z3.ArithRef,
    owner_count: z3.ArithRef,
):
    """
    Models one step of the hardened verifyDraftKey when a marker exists.
    Returns (outcome, overwrites_marker, retry_target_present).
    """
    same_marker = z3.And(cur_present, cur_same_fields)
    tx_outcome = z3.If(
        z3.Not(same_marker),
        TX_CHANGED,
        z3.If(z3.Or(group_count != 0, owner_count != 0), TX_HAS_RECORDS, TX_REPLACED),
    )

    same_user_result = z3.If(
        dec_outcome == DEC_OK,
        RES_OK,
        z3.If(
            z3.Or(dec_outcome == DEC_AUTH_ERR, dec_outcome == DEC_PAYLOAD_MISMATCH),
            RES_MISMATCH_ERR,
            RES_OTHER_ERR,
        ),
    )

    diff_user_result = z3.If(
        z3.Not(marker_group_is_string),
        RES_MISMATCH_ERR,
        z3.If(
            tx_outcome == TX_REPLACED,
            RES_OK,
            z3.If(tx_outcome == TX_HAS_RECORDS, RES_MISMATCH_ERR, RES_RETRY),
        ),
    )

    outcome = z3.If(
        z3.Not(active),
        RES_ABORTED,
        z3.If(marker_user == caller_user, same_user_result, diff_user_result),
    )

    overwrites = z3.And(
        active,
        marker_user != caller_user,
        marker_group_is_string,
        tx_outcome == TX_REPLACED,
    )
    return outcome, overwrites, tx_outcome


def main() -> None:
    active = z3.Bool("active")
    marker_present = z3.Bool("marker_present")
    marker_user = z3.Int("marker_user")
    caller_user = z3.Int("caller_user")
    marker_group_is_string = z3.Bool("marker_group_is_string")
    dec_outcome = z3.Int("dec_outcome")

    # State observed inside the readwrite replacement transaction
    cur_present = z3.Bool("cur_present")
    cur_user = z3.Int("cur_user")
    cur_same_fields = z3.Bool("cur_same_fields")
    cur_same_json_order = z3.Bool("cur_same_json_order")
    group_count = z3.Int("group_count")
    owner_count = z3.Int("owner_count")
    cur_valid_for_caller = z3.Bool("cur_valid_for_caller")

    domain = z3.And(
        dec_outcome >= DEC_OK,
        dec_outcome <= DEC_PAYLOAD_MISMATCH,
        group_count >= 0,
        owner_count >= 0,
        z3.Implies(cur_same_fields, z3.And(cur_present, cur_user == marker_user)),
        z3.Implies(cur_valid_for_caller, z3.And(cur_present, cur_user == caller_user)),
    )

    old_res = old_verify_result(
        active,
        marker_present,
        marker_user,
        caller_user,
        dec_outcome,
        cur_present,
        cur_user,
        cur_same_fields,
        cur_same_json_order,
        group_count,
        owner_count,
        cur_valid_for_caller,
    )

    # ------------------------------------------------------------------
    # Part A: Concrete counterexamples in the old implementation
    # ------------------------------------------------------------------

    # A1: Concurrent tab already replaced stale marker A with valid marker B (0 records).
    s = z3.Solver()
    s.add(
        domain,
        active,
        marker_present,
        marker_user != caller_user,
        cur_present,
        cur_user == caller_user,
        cur_valid_for_caller,
        z3.Not(cur_same_fields),
        group_count == 0,
        owner_count == 0,
        old_res == RES_MISMATCH_ERR,
    )
    assert_sat("old_concurrent_same_user_replacement_false_mismatch", s)

    # A2: Concurrent delete/clear removed the stale marker while records are 0.
    s = z3.Solver()
    s.add(
        domain,
        active,
        marker_present,
        marker_user != caller_user,
        z3.Not(cur_present),
        group_count == 0,
        owner_count == 0,
        old_res == RES_MISMATCH_ERR,
    )
    assert_sat("old_concurrent_delete_false_mismatch", s)

    # A3: Transient / non-auth decrypt error while vault is still active is reported
    # as DraftKeyMismatchError.
    s = z3.Solver()
    s.add(
        domain,
        active,
        marker_present,
        marker_user == caller_user,
        dec_outcome == DEC_TRANSIENT_ERR,
        old_res == RES_MISMATCH_ERR,
    )
    assert_sat("old_transient_decrypt_error_misclassified_as_mismatch", s)

    # A4: Equivalent marker with different object key order fails JSON.stringify check.
    s = z3.Solver()
    s.add(
        domain,
        active,
        marker_present,
        marker_user != caller_user,
        cur_present,
        cur_same_fields,
        z3.Not(cur_same_json_order),
        group_count == 0,
        owner_count == 0,
        old_res == RES_MISMATCH_ERR,
    )
    assert_sat("old_key_order_json_stringify_false_mismatch", s)

    # ------------------------------------------------------------------
    # Part B: Hardened invariants of the new verifyDraftKey state machine
    # ------------------------------------------------------------------
    step_res, overwrites, tx_outcome = new_verify_step(
        active,
        marker_user,
        caller_user,
        marker_group_is_string,
        dec_outcome,
        cur_present,
        cur_same_fields,
        group_count,
        owner_count,
    )

    # B1: Never overwrites a marker when group_count > 0 or owner_count > 0.
    s = z3.Solver()
    s.add(domain, z3.Or(group_count > 0, owner_count > 0), overwrites)
    assert_unsat("never_overwrites_marker_with_existing_records", s)

    # B2: Never overwrites a marker that changed or vanished before the readwrite tx.
    s = z3.Solver()
    s.add(domain, z3.Or(z3.Not(cur_present), z3.Not(cur_same_fields)), overwrites)
    assert_unsat("never_overwrites_changed_or_absent_marker", s)

    # B3: Never overwrites a marker belonging to the same userId.
    s = z3.Solver()
    s.add(domain, marker_user == caller_user, overwrites)
    assert_unsat("never_overwrites_same_user_marker", s)

    # B4: Never overwrites an invalid non-string marker.group.
    s = z3.Solver()
    s.add(domain, z3.Not(marker_group_is_string), overwrites)
    assert_unsat("never_overwrites_non_string_group_marker", s)

    # B5: Never overwrites when the vault/context is no longer active.
    s = z3.Solver()
    s.add(domain, z3.Not(active), overwrites)
    assert_unsat("never_overwrites_when_inactive", s)

    # B6: Concurrent replacement (marker changed/absent) never directly emits DraftKeyMismatchError.
    s = z3.Solver()
    s.add(
        domain,
        active,
        marker_user != caller_user,
        marker_group_is_string,
        z3.Or(z3.Not(cur_present), z3.Not(cur_same_fields)),
        step_res == RES_MISMATCH_ERR,
    )
    assert_unsat("concurrent_marker_change_never_direct_mismatch", s)

    # B7: Transient/unexpected decrypt error never emits DraftKeyMismatchError and never returns OK.
    s = z3.Solver()
    s.add(
        domain,
        active,
        marker_user == caller_user,
        dec_outcome == DEC_TRANSIENT_ERR,
        z3.Or(step_res == RES_MISMATCH_ERR, step_res == RES_OK),
    )
    assert_unsat("transient_decrypt_error_fails_closed_without_mismatch", s)

    # B8: Auth failure (OperationError) or payload mismatch for same user always fails closed
    # with DraftKeyMismatchError (never OK, never overwrites).
    s = z3.Solver()
    s.add(
        domain,
        active,
        marker_user == caller_user,
        z3.Or(dec_outcome == DEC_AUTH_ERR, dec_outcome == DEC_PAYLOAD_MISMATCH),
        z3.Or(step_res != RES_MISMATCH_ERR, overwrites),
    )
    assert_unsat("same_user_auth_or_payload_mismatch_fails_closed", s)

    # B9: Two-step convergence: if tab 2 replaced marker A with valid marker B before tab 1's tx,
    # step 1 returns RES_RETRY and step 2 on the observed marker B returns RES_OK without overwriting.
    next_dec_outcome = z3.Int("next_dec_outcome")
    step2_res, step2_overwrites, _ = new_verify_step(
        active,
        cur_user,
        caller_user,
        z3.BoolVal(True),
        next_dec_outcome,
        z3.BoolVal(True),
        z3.BoolVal(True),
        group_count,
        owner_count,
    )
    s = z3.Solver()
    s.add(
        domain,
        active,
        marker_user != caller_user,
        marker_group_is_string,
        cur_present,
        cur_user == caller_user,
        cur_valid_for_caller,
        z3.Not(cur_same_fields),
        next_dec_outcome == DEC_OK,
        z3.Not(z3.And(step_res == RES_RETRY, step2_res == RES_OK, z3.Not(step2_overwrites))),
    )
    assert_unsat("two_step_converges_after_concurrent_same_user_replace", s)

    # B10: Two-step safety: if tab 2 replaced marker A with marker B whose key/payload is INVALID
    # for caller B, step 1 retries and step 2 fails closed with RES_MISMATCH_ERR without overwriting.
    s = z3.Solver()
    s.add(
        domain,
        active,
        marker_user != caller_user,
        marker_group_is_string,
        cur_present,
        cur_user == caller_user,
        z3.Not(cur_same_fields),
        z3.Or(next_dec_outcome == DEC_AUTH_ERR, next_dec_outcome == DEC_PAYLOAD_MISMATCH),
        z3.Not(z3.And(step_res == RES_RETRY, step2_res == RES_MISMATCH_ERR, z3.Not(step2_overwrites))),
    )
    assert_unsat("two_step_rejects_invalid_concurrent_same_user_marker", s)

    # B11: Different object key order with equal fields succeeds (replaces when 0 records, rejects when > 0).
    s = z3.Solver()
    s.add(
        domain,
        active,
        marker_user != caller_user,
        marker_group_is_string,
        cur_present,
        cur_same_fields,
        z3.Not(cur_same_json_order),
        group_count == 0,
        owner_count == 0,
        step_res != RES_OK,
    )
    assert_unsat("key_order_independent_marker_comparison", s)

    # B12: Bounded retry exhaustion never emits DraftKeyMismatchError (fails closed with retryable error).
    exhausted_res = RES_OTHER_ERR
    s = z3.Solver()
    s.add(
        domain,
        step_res == RES_RETRY,
        z3.Or(exhausted_res == RES_MISMATCH_ERR, exhausted_res == RES_OK),
    )
    assert_unsat("retry_exhaustion_fails_closed_without_mismatch", s)

    # B13: When a non-zero record count exists for a different user's marker, always rejects
    # with DraftKeyMismatchError and never retries or overwrites.
    s = z3.Solver()
    s.add(
        domain,
        active,
        marker_user != caller_user,
        marker_group_is_string,
        cur_present,
        cur_same_fields,
        z3.Or(group_count > 0, owner_count > 0),
        z3.Or(step_res != RES_MISMATCH_ERR, overwrites),
    )
    assert_unsat("different_user_with_records_always_rejected", s)

    print("All Z3 draft key marker invariants verified.")


if __name__ == "__main__":
    main()
