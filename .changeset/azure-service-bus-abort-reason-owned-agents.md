---
"@healthzkit/azure-service-bus": patch
---

Report the check signal's reason (or the `operationTimeoutMs` deadline error) when a check is cancelled, instead of the Azure SDK's `AbortError`. An adapter-owned administration client now uses its own keep-alive HTTP agents, and the adapter gains a `dispose` that destroys them on `kit.close()`. Supplied clients still get no disposal hook and are left untouched.
