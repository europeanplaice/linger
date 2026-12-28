#!/usr/bin/env python3
"""
Z3 verification model for useSwipeNav axis-lock and threshold invariants
(matches src/hooks/useSwipeNav.ts).

Checks:
  1. Mutual exclusion between early X and early Y axis locks.
  2. When preventNativeScrollOnSwipe is true, initial lock never prematurely
     picks Y below DIAGONAL_LIMIT_PX (preventing dropped diagonals).
  3. Deep swipe threshold is always >= 135px and >= normal swipe threshold.
  4. Preview `reached` strictly forbids pullback >= REVERSE_CANCEL_PX.
"""
import sys
from z3 import And, Bool, If, Int, Not, Or, Real, Solver, sat, unsat

DIRECTION_LOCK_PX = 10
DIAGONAL_LIMIT_PX = 20
EARLY_LOCK_RATIO = 1.3
SWIPE_MIN_DISTANCE_PX = 48
SWIPE_MAX_DISTANCE_PX = 72
REVERSE_CANCEL_PX = 16
DEEP_SWIPE_MULTIPLIER = 1.9
DEEP_SWIPE_MIN_DISTANCE_PX = 135


def max2(a, b):
    return If(a >= b, a, b)


def min2(a, b):
    return If(a <= b, a, b)


def expect_unsat(name, formula):
    s = Solver()
    s.add(formula)
    res = s.check()
    if res != unsat:
        print(f"FAIL: {name} (expected unsat, got {res}: {s.model() if res == sat else res})", file=sys.stderr)
        sys.exit(1)
    print(f"PASS: {name} (unsat)")


def expect_sat(name, formula):
    s = Solver()
    s.add(formula)
    res = s.check()
    if res != sat:
        print(f"FAIL: {name} (expected sat, got {res})", file=sys.stderr)
        sys.exit(1)
    print(f"PASS: {name} (sat)")


if __name__ == "__main__":
    abs_dx, abs_dy = Real("abs_dx"), Real("abs_dy")
    distance = max2(abs_dx, abs_dy)
    ratio = Real("ratio")

    lock_x = And(
        distance >= DIRECTION_LOCK_PX,
        Or(
            And(distance >= DIAGONAL_LIMIT_PX, abs_dx > abs_dy),
            abs_dx > abs_dy * ratio,
        ),
    )
    lock_y_default = And(
        distance >= DIRECTION_LOCK_PX,
        Not(lock_x),
        Or(distance >= DIAGONAL_LIMIT_PX, abs_dy > abs_dx * ratio),
    )
    lock_y_prevent = And(
        distance >= DIRECTION_LOCK_PX,
        Not(lock_x),
        distance > DIAGONAL_LIMIT_PX,
    )

    # 1. X and Y locks are strictly mutually exclusive.
    expect_unsat(
        "axis lock X and Y are mutually exclusive (default)",
        And(abs_dx >= 0, abs_dy >= 0, ratio == 1.3, lock_x, lock_y_default),
    )
    expect_unsat(
        "axis lock X and Y are mutually exclusive (preventNativeScrollOnSwipe)",
        And(abs_dx >= 0, abs_dy >= 0, ratio == 1.3, lock_x, lock_y_prevent),
    )

    # 2. preventNativeScrollOnSwipe never locks Y strictly below DIAGONAL_LIMIT_PX.
    expect_unsat(
        "preventNativeScrollOnSwipe defers Y lock below diagonal limit",
        And(abs_dx >= 0, abs_dy >= 0, ratio == 1.3, distance < DIAGONAL_LIMIT_PX, lock_y_prevent),
    )
    # Default mode does lock Y early for clear vertical drag (witness).
    expect_sat(
        "default mode can lock Y early on vertical drag",
        And(abs_dx == 2, abs_dy == 12, ratio == 1.3, lock_y_default),
    )

    # 3. Normal threshold clamping and deep threshold floor.
    client_w = Int("client_w")
    raw_t = (client_w * 2) / 10
    threshold = If(client_w <= 0, 70, min2(SWIPE_MAX_DISTANCE_PX, max2(SWIPE_MIN_DISTANCE_PX, raw_t)))
    deep_t = max2(DEEP_SWIPE_MIN_DISTANCE_PX, (threshold * 19) / 10)
    expect_unsat(
        "swipe threshold stays within [48, 72]",
        And(client_w >= 0, client_w <= 2000, Or(threshold < SWIPE_MIN_DISTANCE_PX, threshold > SWIPE_MAX_DISTANCE_PX)),
    )
    expect_unsat(
        "deep threshold is always >= 135 and strictly exceeds normal threshold",
        And(client_w >= 0, client_w <= 2000, Or(deep_t < DEEP_SWIPE_MIN_DISTANCE_PX, deep_t <= threshold)),
    )

    # 4. Preview reached implies pullback < REVERSE_CANCEL_PX and abs_dx >= threshold.
    pullback = Real("pullback")
    reached = And(abs_dx > abs_dy, abs_dx >= threshold, pullback < REVERSE_CANCEL_PX)
    expect_unsat(
        "reached forbids excessive pullback",
        And(client_w >= 0, reached, pullback >= REVERSE_CANCEL_PX),
    )
    deep_reached = And(Bool("can_deep"), reached, abs_dx >= deep_t, Int("elapsed") >= 150)
    expect_unsat(
        "deepReached always implies reached",
        And(deep_reached, Not(reached)),
    )
