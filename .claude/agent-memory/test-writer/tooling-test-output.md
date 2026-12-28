---
name: tooling-test-output
description: How to read per-test vitest results when the rtk hook truncates verbose output
metadata:
  type: reference
---

The global `rtk` hook rewrites `npx vitest ...` and truncates verbose output (~2000 chars), hiding per-test names/failures.
To get every test's status and first failure line, bypass it and use the JSON reporter:

`rtk proxy npx vitest run <files> --reporter=json --outputFile=<scratchpad>/r.json`, then print
`testResults[].assertionResults[]` (`status`, `fullName`, `failureMessages[0]`) with a short `node -e`.
