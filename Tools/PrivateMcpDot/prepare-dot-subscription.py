#!/usr/bin/env python3
import json
import os
import sqlite3
import sys
import tempfile
import time

from contextlib import closing
from pathlib import Path

if sys.platform == "win32":
    raise SystemExit("This systemd runtime preparation requires a Unix host")

selector = json.loads(Path("/etc/ladybird-private-ui/dot-forwarder.json").read_text())
account = os.environ.get("LADYBIRD_DOT_OWNER", "demo-user")
if selector.get("owner", account) != account:
    raise ValueError("The forwarder owner must match LADYBIRD_DOT_OWNER")
selector["owner"] = account
now = int(time.time() * 1000)
database_path = Path("/var/lib/codex-webhook/events.sqlite")
rows = []
if database_path.is_file():
    with closing(sqlite3.connect(database_path.as_uri() + "?mode=ro", uri=True)) as database:
        database.row_factory = sqlite3.Row
        tables = {
            row["name"]
            for row in database.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN "
                "('demo_subscriptions', 'demo_subscription_starts', 'demo_subscription_grants', 'mcp_event_channels')"
            )
        }
        if "mcp_event_channels" in tables:
            rows = database.execute(
                "SELECT channel.id, channel.generation, channel.started_at AS startedAt, MAX(sub.expires_at) AS expires "
                "FROM mcp_event_channels channel JOIN demo_subscriptions sub "
                "ON sub.owner=channel.owner AND sub.topic=channel.topic "
                "WHERE channel.owner=? AND channel.topic=? AND sub.expires_at>? GROUP BY channel.id",
                (account, selector["topic"], now),
            ).fetchall()
        elif len(tables) == 3:
            rows = database.execute(
                "SELECT sub.id, sub.expires_at AS expires, started.started_at AS startedAt, grant.generation "
                "FROM demo_subscriptions AS sub "
                "JOIN demo_subscription_grants AS grant ON grant.id = sub.id "
                "LEFT JOIN demo_subscription_starts AS started ON started.id = sub.id "
                "WHERE sub.owner = ? AND sub.topic = ? AND sub.expires_at > ?",
                (account, selector["topic"], now),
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
