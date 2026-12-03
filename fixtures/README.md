# Public contract vectors

These files contain test data, not user credentials or private workspace data.

- `auth-v1.json`: public HKDF, workspace identity and verifier vectors.
- `sync-v1.json`: strict mutation envelope and canonical JSON/hash vector.
- `stat-sync-v1.json`: nullable-stat wire extension and zero-XP stat creation;
  metadata patches cannot edit the immutable key or ledger projection.
- `task-awards-rpg-v1.json`: ordinary-task XP/Gold and deadline boundaries.
- `levels-rpg-v1.json`: global/stat transition costs and total-XP progression,
  including threshold−1/threshold and `Number.MAX_SAFE_INTEGER`.
- `recurrence-rpg-v1.json`: strict daily/weekly parsing, COUNT/UNTIL, DTSTART,
  canonical local keys/instants, Moscow/New_York/Lord_Howe and DST gap/overlap.

Go and TypeScript consume the same vectors. Levels are derived from confirmed
total XP; no vector authorizes retroactive ledger awards or habit/shop features.

## Independent level oracle

For coefficient `c` and rational exponent `p/q`, let:

```text
r = floor_integer_qth_root((2*c)^q * L^p)
XP_required(L) = floor((r+1)/2)
```

This is exact nonnegative round-half-up, without floating-point exponentiation.
Global uses `(c,p,q)=(100,3,2)`; stats use `(60,7,5)`. An independent Python
integer-root calculation verified every published cost and accumulated threshold,
including the large totals. Production Go/TS use a floating candidate checked
against exact integer half boundaries (and binary search if the candidate fails).
The candidate is not the source of truth for rounding.

The maximum-total rows deliberately retain nonzero progress. The next threshold
would exceed the safe-integer total bound, but the current level's transition
cost remains representable; the calculators do not impose an arbitrary level cap.
