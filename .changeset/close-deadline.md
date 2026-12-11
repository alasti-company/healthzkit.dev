---
"healthzkit": minor
---

Add optional `closeTimeoutMs` configuration to bound `kit.close()` across pending checks and adapter disposal. When the deadline expires, attempt every distinct adapter's cleanup and reject with the exported `HealthKitCloseTimeoutError`, even if cleanup hangs. Repeated close calls return the same promise. Omitting the deadline preserves unlimited waiting, and existing check signal cancellation is unchanged.
