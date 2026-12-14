# Authentication Design

## Token Validation

The auth service (`src/auth.ts`) MUST validate JWT expiration (`exp`) on every request before granting access.
For token signing details, see [Token 规范](./token-spec.md).

## Storage Dependency

Session persistence follows `docs/adr/0001-use-sqlite.md` as the active backend specification.

## Refresh Token Rules

Upon access token expiry, the client submits its refresh token to exchange for a fresh access token; any expired refresh token is rejected without issuing a new session.

## Concurrency & Code Style

- 确保接口高并发安全。
- All TypeScript files in auth must use 2-space indentation and single quotes for imports.
