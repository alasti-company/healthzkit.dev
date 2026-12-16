---
"@healthzkit/cockroach": patch
---

Recognize supplied `pg` pools by their pool shape instead of `instanceof Pool`, so a pool from a different `pg` copy (a second version or a bundled copy) is borrowed from and released like any other pool, matching `@healthzkit/postgres`. Direct and pool clients are still queried as-is.
