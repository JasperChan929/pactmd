import json
from pathlib import Path
from typing import Any


class JsonFileStorage:
    """Stores workspace records in a local JSON file instead of SQLite."""

    def __init__(self, file_path: str = "data/store.json") -> None:
        self.path = Path(file_path)

    def load(self) -> dict[str, Any]:
        if not self.path.exists():
            return {}
        return json.loads(self.path.read_text(encoding="utf-8"))

    def save(self, payload: dict[str, Any]) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.path.write_text(json.dumps(payload, indent=2), encoding="utf-8")
