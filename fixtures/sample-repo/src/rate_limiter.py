import time
from collections import defaultdict, deque


class LoginRateLimiter:
    """Sliding-window rate limiter protecting the user login endpoint."""

    def __init__(self, max_attempts: int = 5, window_seconds: int = 60) -> None:
        self.max_attempts = max_attempts
        self.window_seconds = window_seconds
        self._hits: dict[str, deque[float]] = defaultdict(deque)

    def allow_login(self, user_key: str, now: float | None = None) -> bool:
        ts = now if now is not None else time.monotonic()
        bucket = self._hits[user_key]
        cutoff = ts - self.window_seconds
        while bucket and bucket[0] <= cutoff:
            bucket.popleft()
        if len(bucket) >= self.max_attempts:
            return False
        bucket.append(ts)
        return True
