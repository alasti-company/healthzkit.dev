---
"@healthzkit/minio": patch
---

Destroy the HTTP agent created for an adapter-owned MinIO client when the adapter is disposed. Supplied clients and caller-provided agents stay open.
