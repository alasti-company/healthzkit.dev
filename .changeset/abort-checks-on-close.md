---
"healthzkit": minor
---

Abort the `CheckContext.signal` of in-flight checks with `Error("HealthKit is closing")` as soon as `kit.close()` starts. Drivers that honor the signal can settle and release borrowed connections without waiting for the check timeout, while drivers that ignore it still run until they settle. Supplied clients remain open, `dispose()` still waits for in-flight work to settle, and `beginDrain()` and `stop()` leave in-flight signals untouched.
