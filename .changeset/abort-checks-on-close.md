---
"healthzkit": minor
---

Abort any non-aborted `CheckContext.signal` of in-flight checks with `Error("HealthKit is closing")` as soon as `kit.close()` starts; operations that already timed out retain their timeout reason. Drivers that honor the signal can settle and release borrowed connections without waiting for the check timeout, while drivers that ignore it still run until they settle. Supplied clients remain open, `dispose()` still waits for in-flight work to settle, `close()` suppresses hook events for checks still in flight during shutdown, and `beginDrain()` and `stop()` leave in-flight signals untouched.
