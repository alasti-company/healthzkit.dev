---
"@healthzkit/dynamo": patch
"@healthzkit/s3": patch
---

Deprecate `dynamoV2Adapter`, `s3V2Adapter`, and their option types. Use `dynamoV3Adapter` with `@aws-sdk/client-dynamodb` and `s3V3Adapter` with `@aws-sdk/client-s3`. The v2 factories and `/v2` import paths will be removed in a future major release.
