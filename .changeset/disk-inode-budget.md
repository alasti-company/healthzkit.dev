---
"@healthzkit/node": minor
---

Add an opt-in inode floor to `diskAdapter`: `minAvailableInodes` (positive safe integer) and `minAvailableInodePercent` (greater than 0 through 100), both inclusive and validated like `minAvailableBytes` and `minAvailablePercent`. The check reads `ffree` and `files` from the same `statfs` call, fails when an inode threshold is missed or the filesystem reports zero or invalid inode counts, and adds `availableInodes`, `totalInodes`, and `availableInodePercent` to metadata. Checks that set only byte thresholds behave as before. An inode threshold alone is now a valid configuration. Values are the filesystem's reported free inodes; inode quotas and overlay mounts can disagree. No file is written.
