---
"@healthzkit/redis": patch
---

Stop a node-redis client the adapter created when close runs before the connection is ready, so a refused connection does not keep reconnecting. Connection errors on that client are returned as check results.
