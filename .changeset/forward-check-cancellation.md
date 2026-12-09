---
"@healthzkit/mongo": patch
"@healthzkit/redis": patch
---

Forward the health check abort signal to node-redis commands and MongoDB pings when that driver call can cancel one operation without closing a supplied client.
