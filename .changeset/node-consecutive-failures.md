---
"@healthzkit/node": minor
---

Add an opt-in `failAfterConsecutive` count to `memoryAdapter`, `eventLoopAdapter`, and `diskAdapter`. It is a positive safe integer, validated like the other counts. When set, the check returns `ok` for the first N-1 consecutive bad observations, fails on the Nth, and returns `ok` on the next good observation, which resets the count. Memory and disk count each `check()` call on the adapter instance; the event loop counts completed windows. Read errors, cancellation, and event-loop warm-up still fail at once and do not change the count. The option appears in metadata only when set. Omit it and one bad observation fails the check, as before.
