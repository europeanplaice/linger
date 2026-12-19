# Formal verification

From the repository root, use Lean from `lean-toolchain` (via elan or PATH)
and Python 3 with a virtual environment.

```sh
bash verification/check-lean.sh
python3 -m venv /tmp/linger-z3
source /tmp/linger-z3/bin/activate
python3 -m pip install -r verification/requirements.txt
bash verification/check-z3.sh
```

Keep the Lean Linux release SHA-256 in the workflow in sync with lean-toolchain.
Lean warnings fail CI. A conservative source scan rejects explicit axioms and
proof placeholders, including mentions in comments. Keep diagnostic
`#print axioms` commands on separate lines.

Each *_z3.py must raise on an unexpected result. For each .smt2 file, commit
a matching .smt2.expected file with one sat or unsat per query in order.
A sat result can document a known counterexample.

These models are independent of the application. Update them and the
corresponding TypeScript regression tests together when changing behavior.
