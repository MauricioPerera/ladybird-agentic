"""Scope managed skills and authorize individual document operations."""

import json
import os
import secrets
import threading
import time

from pathlib import Path
from urllib.parse import urlsplit

APPROVAL_PATH = "/ladybird/document-approval/"
INTERNAL_PATH = "/internal/document-approval"
CREDENTIAL = "ladybird-document-approval"
ID_PATTERN = r"[A-Za-z0-9_-]{43}"
TTL = 300


def credential_path():
    return Path(os.environ["CREDENTIALS_DIRECTORY"]) / CREDENTIAL


class ScopedSkills:
    def __init__(self, root):
        self.root = root
        self.bindings = json.loads((root / "bindings.json").read_text(encoding="utf-8"))

    def matching(self, container_id, tab):
        url = urlsplit(tab["url"])
        origin = f"{url.scheme}://{url.netloc}"
        path = url.path or "/"
        if tab.get("mcp_access_mode") not in ("same_origin", "full"):
            return []
        return [
            binding
            for binding in self.bindings
            if binding.get("container_id", container_id) == container_id
            and binding["origin"] == origin
            and (path == binding["page"].rstrip("/") or path.startswith(binding["page"].rstrip("/") + "/"))
        ]

    def read(self, skill_id):
        return (self.root / skill_id / "SKILL.md").read_text(encoding="utf-8")


class DocumentApprovals:
    def __init__(self, origin):
        self.origin = origin
        self.requests = {}
        self.lock = threading.Lock()

    def _active(self, now):
        self.requests = {key: value for key, value in self.requests.items() if value[0] > now}

    def request(self, target):
        with self.lock:
            now = time.monotonic()
            self._active(now)
            for existing_id, (existing_expiry, existing_target, _) in self.requests.items():
                if existing_target == target:
                    request_id, expiry = existing_id, existing_expiry
                    break
            else:
                if len(self.requests) >= 128:
                    return None
                request_id = secrets.token_urlsafe(32)
                expiry = now + TTL
                self.requests[request_id] = (expiry, target, False)
            return {
                "status": "approval_required",
                "approval_id": request_id,
                "approval_url": f"{self.origin}{APPROVAL_PATH}{request_id}",
                "expires_in_seconds": int(expiry - now),
                "message": f"Ofrece al usuario el enlace para autorizar esta operación en {target[0]} con Google Authenticator. "
                "Después de que confirme, repite la misma llamada con este approval_id.",
            }

    def portal(self, request_id, *, approve=False):
        with self.lock:
            now = time.monotonic()
            self._active(now)
            entry = self.requests.get(request_id)
            if entry is None:
                return None
            _, target, approved = entry
            container_id, chat, _, filename, *operation = target
            if approve and not approved:
                self.requests[request_id] = (now + TTL, target, True)
            return {
                "container_id": container_id,
                "chat": chat,
                "filename": filename,
                "approved": approved or approve,
                "operation": operation[0] if operation else "read_pdf",
            }

    def status(self, request_id):
        with self.lock:
            now = time.monotonic()
            self._active(now)
            entry = self.requests.get(request_id)
            if entry is None:
                return {"status": "expired"}
            return {"status": "approved" if entry[2] else "pending", "expires_in_seconds": int(entry[0] - now)}

    def consume(self, request_id, target):
        with self.lock:
            self._active(time.monotonic())
            record = self.requests.get(request_id)
            if record is None or record[1:] != (target, True):
                return False
            del self.requests[request_id]
            return True
