import json
import sqlite3
import sys
from pathlib import Path


tables = {
    "schedules": "scope, day, queue, post_id, hours, revision, day_complete",
    "notices": "post_id, text, day, revision",
    "subscribers": "chat_id, queue, outage_reminders, reminders",
    "deliveries": "scope, day, queue, revision, chat_id",
    "notice_deliveries": "post_id, revision, chat_id",
    "outage_reminder_deliveries": "day, minute, chat_id",
    "schedule_sources": "post_id, scope, day, queue, hours, published, is_update",
    "reminder_sent": "chat_id, day, queue, start",
    "gemini_post_cache": "source_hash, rows_json, cached_at",
}


def read_snapshot(path):
    with sqlite3.connect(":memory:") as db:
        db.row_factory = sqlite3.Row
        db.executescript(path.read_text(encoding="utf-8"))
        legacy_reminders = any(row["name"] == "outage_reminders" for row in db.execute("PRAGMA table_info(subscribers)"))
        legacy_deliveries = db.execute(
            "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'outage_reminder_deliveries'"
        ).fetchone()
        snapshot = {}
        for table, columns in tables.items():
            # Some deployments never ran the older reminder migration.
            if table == "outage_reminder_deliveries" and not legacy_deliveries:
                snapshot[table] = []
                continue
            if table == "subscribers" and not legacy_reminders:
                columns = columns.replace("outage_reminders", "0 AS outage_reminders")
            snapshot[table] = [dict(row) for row in db.execute(f"SELECT {columns} FROM {table}")]
        return snapshot


if __name__ == "__main__":
    json.dump(read_snapshot(Path(sys.argv[1])), sys.stdout, ensure_ascii=False)
