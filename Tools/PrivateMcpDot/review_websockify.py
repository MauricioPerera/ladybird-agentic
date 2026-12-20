"""Launch the existing WebSocketProxy with its original started() hook.

One private inherited pipe reports bind completion; no second listener/proxy,
port probes, state scans or wrapping commands are created.
"""

import importlib
import os
import sys


def run(ready_fd, target_port, proxy_type=None):
    if type(ready_fd) is not int or ready_fd < 3 or type(target_port) is not int or not 1 <= target_port <= 65535:
        raise ValueError("Invalid inherited review handoff")
    if proxy_type is None:
        proxy_type = importlib.import_module("websockify.websocketproxy").WebSocketProxy

    class ReadyProxy(proxy_type):
        def started(self):
            super().started()
            # Upstream calls started only after its actual bind/listen.
            os.write(ready_fd, b"R")
            os.close(ready_fd)

    ReadyProxy(
        listen_host="127.0.0.1",
        listen_port=6095,
        target_host="127.0.0.1",
        target_port=target_port,
        web="/usr/share/novnc",
        daemon=False,
        file_only=True,
    ).start_server()


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit(2)
    run(int(sys.argv[1]), int(sys.argv[2]))
