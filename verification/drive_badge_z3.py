"""Drive-only render decisions, excluding animation timing. Requires z3-solver."""
import z3 as z

def probe(name, violation):
    s = z.Solver()
    s.add(violation)
    result = s.check()
    print(name, result)
    if result != z.unsat:
        raise RuntimeError(s.model() if result == z.sat else result)

prev, pending, loading, failed, version, dirty, conflict, saving, committed = z.Bools(
    'prev pending loading failed version dirty conflict saving committed')
waiting = z.Or(pending, loading)
ready = z.And(z.Not(loading), z.Not(failed), z.Or(version, committed),
              z.Or(z.Not(dirty), committed), z.Not(conflict))
held = z.And(waiting, prev, z.Not(failed))
visible = z.Or(held, z.And(z.Not(waiting), ready))
check = z.And(z.Not(waiting), ready, version, z.Not(dirty), z.Not(saving))
carry = z.If(held, prev, check)
probe('outgoing or unindexed draft check', z.And(waiting, check))
probe('unknown listing loses logo or memory', z.And(waiting, prev, z.Not(failed),
                                                    z.Not(z.And(visible, carry))))
probe('unearned startup logo', z.And(waiting, z.Not(prev), visible))
probe('failed load retains logo', z.And(failed, visible))
probe('invalid saved check', z.And(check, z.Or(conflict, dirty, saving, z.Not(version))))
probe('settled saved entry loses logo', z.And(z.Not(waiting), version, z.Not(dirty),
      z.Not(failed), z.Not(conflict), z.Not(saving), z.Not(z.And(visible, check, carry))))
