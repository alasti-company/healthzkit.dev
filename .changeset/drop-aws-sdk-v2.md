---
"@healthzkit/dynamo": major
"@healthzkit/s3": major
---

Remove the AWS SDK v2 exports. `dynamoV2Adapter`, `s3V2Adapter`, `@healthzkit/dynamo/v2`, and `@healthzkit/s3/v2` are gone. Use `dynamoV3Adapter` from `@healthzkit/dynamo` or `@healthzkit/dynamo/v3`, and `s3V3Adapter` from `@healthzkit/s3` or `@healthzkit/s3/v3`.
