"""Read the operator-owned policy; integrations never write or grant permissions."""

import json
import os

from pathlib import Path
from urllib.parse import urlsplit


def permission(profile, url):
    path = os.environ.get("LADYBIRD_PERMISSIONS_FILE")
    if not path:
        return None  # An installation that has not enabled the new model.
    try:
        raw = Path(path).read_bytes()
        if len(raw) > 1024 * 1024:
            raise ValueError("oversized policy")
        root = json.loads(raw)
        if root.get("version") != 1 or type(root.get("revision")) is not int or not isinstance(root.get("rules"), list):
            raise ValueError("invalid policy")
        address = urlsplit(url)
        origin = f"{address.scheme}://{address.netloc}"
        result = {"mode": "read_only", "documents": False, "events": False, "revision": root["revision"]}
        length = -1
        for rule in root["rules"]:
            prefix = rule.get("path", "/")
            if rule.get("container_id") != profile or rule.get("origin") != origin:
                continue
            if address.path != prefix and not address.path.startswith(prefix if prefix.endswith("/") else prefix + "/"):
                continue
            if len(prefix) >= length:
                result.update(rule, revision=root["revision"])
                length = len(prefix)
        if result["mode"] not in {"read_only", "approval", "full", "blocked"}:
            raise ValueError("invalid mode")
        return result
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        return {"mode": "blocked", "documents": False, "events": False, "revision": -1}


def documents_allowed(profile):
    current = permission(profile, "https://web.whatsapp.com/")
    return (
        current is not None
        and current["mode"] != "blocked"
        and (current["mode"] == "full" or current.get("documents") is True)
    )
