---
"@healthzkit/redis": minor
---

`upstashAdapter` forwards `CheckContext.signal` when it owns the client. The `url`/`token` shortcut now builds its `Redis` client with the function form of `signal`, which reads the current check's signal on every request. A check deadline or `kit.close()` rejects the in-flight `ping()`/`exec()` request with the signal's reason instead of letting it run, and the check does not send a request for a context that is already aborted. Requests the `metadata` hook sends through that client use the same signal. A supplied client gets no signal and behaves as before: `ping()` and `exec()` take no per-call signal, and a client-level signal would cancel every request on that client.
