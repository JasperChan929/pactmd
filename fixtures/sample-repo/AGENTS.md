# Sample App Agent Entrypoint

## Global Invariants

- **INV-01**: All TypeScript modules MUST use named exports; default exports are strictly forbidden across the codebase.
- **INV-02**: Every authentication token validation MUST verify token expiration (`exp`) against current UTC time.

## Documentation Map

- [README.md](./README.md)
- [docs/design/auth.md](./docs/design/auth.md)
- [docs/design/style.md](./docs/design/style.md)
- [docs/design/export.md](./docs/design/export.md)
- [notes/cache-guide.md](./notes/cache-guide.md)

## Non-goals

- Multi-region active-active database replication is out of scope for this sample service.
- Mobile native SDK generation is not supported.
