"""Open operator-configured initial tabs before background readers start."""

import json
import os
import time
import urllib.request

from pathlib import Path

tabs = json.loads(os.environ.get("LADYBIRD_BOOTSTRAP_TABS", "[]"))
if not isinstance(tabs, list) or any(
    not isinstance(tab, dict)
    or set(tab) != {"container_id", "url"}
    or not isinstance(tab["container_id"], str)
    or not isinstance(tab["url"], str)
    or not tab["url"].startswith("https://")
    for tab in tabs
):
    raise ValueError("Invalid LADYBIRD_BOOTSTRAP_TABS")
if tabs:
    until = time.monotonic() + 45
    headers = {
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-03-26",
    }

    def rpc(method, params, notification=False):
        message = {"jsonrpc": "2.0", "method": method, "params": params}
        if not notification:
            message["id"] = 1
        request = urllib.request.Request(
            "http://127.0.0.1:7334/mcp", data=json.dumps(message).encode(), headers=headers
        )
        with urllib.request.urlopen(request, timeout=12) as response:
            session = response.headers.get("Mcp-Session-Id")
            if session:
                headers["Mcp-Session-Id"] = session
            raw = response.read().decode()
            if not raw:
                return None
            if response.headers.get("Content-Type", "").startswith("text/event-stream"):
                raw = next(line[6:] for line in raw.splitlines() if line.startswith("data: "))
            result = json.loads(raw)
            if result.get("error") or result.get("result", {}).get("isError"):
                raise RuntimeError("Ladybird rejected configured initial tabs")
            return result["result"]

    while True:
        try:
            headers["Authorization"] = "Bearer " + Path("/run/ladybird-private-mcp/token").read_text().strip()
            rpc(
                "initialize",
                {
                    "protocolVersion": "2025-03-26",
                    "capabilities": {},
                    "clientInfo": {"name": "configured-initial-tabs", "version": "1"},
                },
            )
            rpc("notifications/initialized", {}, True)
            break
        except (OSError, ValueError, RuntimeError):
            if time.monotonic() >= until:
                raise
            time.sleep(0.5)
    result = rpc("tools/call", {"name": "list_tabs", "arguments": {}})
    if result is None:
        raise RuntimeError("Ladybird returned no configured initial tabs")
    current = (result.get("structuredContent") or json.loads(result["content"][0]["text"]))["tabs"]
    for tab in tabs:
        if any(item["container_id"] == tab["container_id"] and item["url"] == tab["url"] for item in current):
            continue
        rpc(
            "tools/call",
            {
                "name": "open_tab",
                "arguments": {
                    **tab,
                    "activate": False,
                    "wait_for_load": False,
                },
            },
        )
    print("Configured initial tabs opened through native MCP.")
