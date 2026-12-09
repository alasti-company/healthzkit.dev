---
"@healthzkit/redis": patch
---

Stop a node-redis client the adapter created when close runs before the connection is ready, including while the first connect is still retrying. Redis 4 clients are disconnected. Later clients are destroyed. Connection errors on that client are returned as check results.
