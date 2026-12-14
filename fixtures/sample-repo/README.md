# Sample Polyglot Service

A cross-language (TypeScript + Python) reference application used for pactmd benchmarking.

## Architecture Overview

Core utilities are located in `src/legacy/helper.ts` and authentication lives in `src/auth.ts`.
Data persistence is handled by `src/storage.py` and CSV reporting by `src/export/csv.ts`.

## JWT Refresh Policy

When an access token expires, clients must send the refresh token to obtain a newly minted access token, and expired refresh tokens must be rejected immediately.

## Quick Usage Example

```ts
// Placeholder example inside a fenced code block (must never trigger missing-path)
import { run } from 'path/to/your-file.ts';
run();
```

## Historical Migration Note

<!-- pactmd-ignore: 历史背景说明 -->
Early prototypes briefly used `src/old/export_v0.ts` before moving to the TypeScript CSV exporter.
