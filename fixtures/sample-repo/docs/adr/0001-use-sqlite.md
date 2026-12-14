---
status: superseded
---

# ADR 0001: Use SQLite for Local Persistence

Status: Superseded

## Context

In v0.1 we evaluated SQLite in `src/db/sqlite_legacy.py` for local record storage.
This decision has since been superseded by lightweight JSON file storage.
