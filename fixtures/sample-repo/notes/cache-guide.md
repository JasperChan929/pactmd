# Cache Behavior Notes

`src/cache.ts` provides an in-memory TTL cache for hot API lookups.

## Expiration Defaults

The cache default TTL is 60 seconds when callers omit an explicit timeout parameter.
Entries older than the TTL are evicted lazily on read.
