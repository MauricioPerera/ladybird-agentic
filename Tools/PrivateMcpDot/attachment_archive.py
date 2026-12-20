"""Private archive of bounded attachments and their processing results."""

import hashlib
import json
import secrets
import sqlite3
import threading
import time

from contextlib import closing
from pathlib import Path

MAX_BYTES = 8 * 1024 * 1024
TICKET_TTL = 120
INTERNAL_DOWNLOAD = "/internal/archive-download"
DOWNLOAD_PATH = "/ladybird/archive-download/"


class AttachmentArchive:
    def __init__(self, database, origin):
        self.database = database
        self.origin = origin
        self.lock = threading.Lock()
        self.tickets = {}
        with closing(self.connect()) as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.executescript("""
                CREATE TABLE IF NOT EXISTS blobs (
                    profile TEXT NOT NULL, digest TEXT NOT NULL, payload BLOB NOT NULL,
                    PRIMARY KEY (profile, digest)
                );
                CREATE TABLE IF NOT EXISTS attachments (
                    id TEXT PRIMARY KEY, profile TEXT NOT NULL, chat TEXT NOT NULL,
                    chat_key TEXT NOT NULL, filename TEXT NOT NULL, mime_type TEXT NOT NULL,
                    kind TEXT NOT NULL, digest TEXT NOT NULL, size INTEGER NOT NULL,
                    saved_at INTEGER NOT NULL, search_name TEXT NOT NULL, processing TEXT NOT NULL,
                    derived TEXT,
                    UNIQUE (profile, chat_key, filename, kind, digest),
                    FOREIGN KEY (profile, digest) REFERENCES blobs (profile, digest)
                );
                CREATE INDEX IF NOT EXISTS attachments_profile_date ON attachments (profile, saved_at DESC, id);
                """)

    def connect(self):
        db = sqlite3.connect(self.database, timeout=5)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys=ON")
        return db

    @staticmethod
    def metadata(row):
        return {
            "archive_id": row["id"],
            "container_id": row["profile"],
            "chat": row["chat"],
            "filename": row["filename"],
            "mime_type": row["mime_type"],
            "kind": row["kind"],
            "sha256": row["digest"],
            "bytes": row["size"],
            "saved_at": row["saved_at"],
            "processing_status": row["processing"],
        }

    def save(self, profile, chat, chat_identity, filename, mime, kind, data):
        if not 0 < len(data) <= MAX_BYTES:
            raise ValueError("Attachment exceeds the private archive's capture limit")
        if (
            not filename
            or len(filename) > 240
            or Path(filename).name != filename
            or any(ord(char) < 32 or ord(char) == 127 or char in "/\\" for char in filename)
        ):
            raise ValueError("Invalid archived filename")
        digest = hashlib.sha256(data).hexdigest()
        chat_key = chat_identity or chat
        with closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("INSERT OR IGNORE INTO blobs VALUES (?, ?, ?)", (profile, digest, data))
            db.execute(
                "INSERT OR IGNORE INTO attachments VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)",
                (
                    secrets.token_hex(16),
                    profile,
                    chat,
                    chat_key,
                    filename,
                    mime,
                    kind,
                    digest,
                    len(data),
                    int(time.time()),
                    (filename + " " + chat).casefold(),
                    "saved" if kind in {"image", "video"} else "pending",
                ),
            )
            row = db.execute(
                "SELECT * FROM attachments WHERE profile=? AND chat_key=? AND filename=? AND kind=? AND digest=?",
                (profile, chat_key, filename, kind, digest),
            ).fetchone()
            return self.metadata(row)

    def finish(self, profile, archive_id, derived):
        with closing(self.connect()) as db, db:
            db.execute(
                "UPDATE attachments SET processing=?, derived=? WHERE profile=? AND id=? AND processing!='complete'",
                (
                    "complete" if derived is not None else "failed",
                    json.dumps(derived, ensure_ascii=False) if derived is not None else None,
                    profile,
                    archive_id,
                ),
            )

    def list(self, profile, query, kind, limit, offset):
        with closing(self.connect()) as db:
            rows = db.execute(
                "SELECT id, profile, chat, filename, mime_type, kind, digest, size, saved_at, processing "
                "FROM attachments WHERE profile=? AND instr(search_name, ?) > 0 AND (?='' OR kind=?) "
                "ORDER BY saved_at DESC,id LIMIT ? OFFSET ?",
                (profile, query.casefold(), kind, kind, limit + 1, offset),
            ).fetchall()
            return {
                "files": [self.metadata(row) for row in rows[:limit]],
                "next_offset": offset + limit if len(rows) > limit else None,
            }

    def get(self, profile, archive_id, *, derived=False):
        with closing(self.connect()) as db:
            row = db.execute("SELECT * FROM attachments WHERE profile=? AND id=?", (profile, archive_id)).fetchone()
            if row is None:
                return None
            result = self.metadata(row)
            if derived and row["derived"] is not None:
                result["extraction"] = json.loads(row["derived"])
            return result

    def link(self, profile, archive_id):
        ticket = secrets.token_urlsafe(32)
        with self.lock:
            now = time.monotonic()
            self.tickets = {key: item for key, item in self.tickets.items() if item[2] > now}
            if len(self.tickets) >= 128:
                raise ValueError("Too many pending archive links")
            self.tickets[hashlib.sha256(ticket.encode("ascii")).digest()] = (profile, archive_id, now + TICKET_TTL)
        return {"download_url": f"{self.origin}{DOWNLOAD_PATH}#{ticket}", "expires_in_seconds": TICKET_TTL}

    def download(self, ticket):
        with self.lock:
            target = self.tickets.pop(hashlib.sha256(ticket.encode("ascii")).digest(), None)
        if target is None or target[2] <= time.monotonic():
            return None
        return self.original(*target[:2])

    def original(self, profile, archive_id):
        with closing(self.connect()) as db:
            row = db.execute(
                "SELECT a.filename, a.mime_type, a.digest, b.payload FROM attachments AS a "
                "JOIN blobs AS b ON b.profile=a.profile AND b.digest=a.digest WHERE a.profile=? AND a.id=?",
                (profile, archive_id),
            ).fetchone()
            if row is None or hashlib.sha256(row["payload"]).hexdigest() != row["digest"]:
                return None
            return row["filename"], row["mime_type"], row["payload"]
