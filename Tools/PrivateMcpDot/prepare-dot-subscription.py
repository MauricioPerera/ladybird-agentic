#!/usr/bin/env python3
import json
import os
import sqlite3
import tempfile
import time

from contextlib import closing
from pathlib import Path

selector = json.loads(Path("/etc/ladybird-private-ui/dot-forwarder.json").read_text())
now = int(time.time() * 1000)
database_path = Path("/var/lib/codex-webhook/events.sqlite")
rows = []
if database_path.is_file():
    with closing(sqlite3.connect(database_path.as_uri() + "?mode=ro", uri=True)) as database:
        database.row_factory = sqlite3.Row
        if database.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'demo_subscriptions'"
        ).fetchone():
            rows = database.execute(
                "SELECT id, url, secret, expires_at AS expires FROM demo_subscriptions "
                "WHERE owner = ? AND topic = ? AND expires_at > ?",
                (selector["owner"], selector["topic"], now),
            ).fetchall()
selector["subscription"] = dict(rows[0]) if len(rows) == 1 else None

directory = Path(os.environ["RUNTIME_DIRECTORY"])
owner = directory.stat()
descriptor, temporary = tempfile.mkstemp(prefix=".subscription-", dir=directory)
try:
    with os.fdopen(descriptor, "w") as stream:
        json.dump(selector, stream)
        os.fchown(stream.fileno(), owner.st_uid, owner.st_gid)
    os.replace(temporary, directory / "subscription.json")
finally:
    Path(temporary).unlink(missing_ok=True)
