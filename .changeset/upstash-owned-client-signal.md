---
"@healthzkit/redis": minor
---

`upstashAdapter` forwards `CheckContext.signal` when it owns the client. For a check with a context, the `url`/`token` shortcut builds a `Redis` client for that check with the function form of `signal` (`() => context.signal`), so concurrent checks that share the adapter never share a signal or an auto-pipelined request. Checks without a context reuse one client with no signal. A check deadline or `kit.close()` rejects the in-flight `ping()`/`exec()` request with the signal's reason instead of letting it run, and the check does not send a request for a context that is already aborted. Requests the `metadata` hook sends through that check's client use the same signal. A supplied client gets no signal and behaves as before: `ping()` and `exec()` take no per-call signal, and a client-level signal would cancel every request on that client.
