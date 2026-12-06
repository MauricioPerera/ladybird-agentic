#!/usr/bin/env python3
"""Socket-activated PDF extraction in a fresh, private Unkernel guest."""

import base64
import hashlib
import json
import os
import re
import struct
import subprocess
import sys

from pathlib import Path

INSTALL = Path("/var/lib/ladybird-unkernel")
SIDECAR = Path(__file__).resolve().parents[1] / "UnkernelSandboxMCP"
NODE = "/usr/bin/node"
MAX_PDF = 8 * 1024 * 1024
MAX_PAGES = 50
MAX_OUTPUT_BYTES = 192 * 1024
# Keep JSON escaping and metadata below the gateway's 256 KiB frame limit.
MAX_JSON_TEXT_BYTES = 224 * 1024
PART_BYTES = 1024 * 1024
GUEST_COMMAND = (
    "set -eu; umask 077; "
    'for part in /mnt/artifacts/inline/pdf-*.b64; do base64 -d "$part"; done > /tmp/input.pdf; '
    "pdfinfo /tmp/input.pdf | awk '/^Pages:/ {print $2}'; "
    f"pdftotext -f 1 -l {MAX_PAGES} -enc UTF-8 -layout /tmp/input.pdf /mnt/out/result.txt"
)


class PdfError(Exception):
    pass


def check(condition, message):
    if not condition:
        raise PdfError(message)


def call(identifier, name, **arguments):
    return json.dumps(
        {"jsonrpc": "2.0", "id": identifier, "method": "tools/call", "params": {"name": name, "arguments": arguments}}
    )


def fit_response_text(text):
    def size(value):
        return len(json.dumps(value, ensure_ascii=False).encode("utf-8"))

    if size(text) <= MAX_JSON_TEXT_BYTES:
        return text

    low, high = 0, len(text)
    while low < high:
        midpoint = (low + high + 1) // 2
        if size(text[:midpoint]) <= MAX_JSON_TEXT_BYTES:
            low = midpoint
        else:
            high = midpoint - 1
    return text[:low]


def extract_pdf(pdf):
    # Stream chunks through readonly inline files. No browser token enters this service.
    chunks = {
        f"pdf-{index:02d}.b64": base64.b64encode(pdf[offset : offset + PART_BYTES]).decode("ascii")
        for index, offset in enumerate(range(0, len(pdf), PART_BYTES))
    }
    messages = [
        call(1, "sandbox_exec", cmd="/bin/sh", args=["-c", GUEST_COMMAND], files=chunks, timeout_ms=35_000),
        call(2, "sandbox_status"),
        call(3, "sandbox_read_output", path="result.txt", max_bytes=MAX_OUTPUT_BYTES),
        call(4, "sandbox_reset"),
    ]
    env = {
        key: value
        for key, value in os.environ.items()
        if not key.startswith(("LADYBIRD_MCP_", "UNKERNEL_")) and key != "NODE_OPTIONS"
    }
    env.update(
        XDG_CACHE_HOME=str(INSTALL / "cache"),
        UNKERNEL_DISTRO="alpine",
        UNKERNEL_ALLOW_DISTRO_DOWNLOAD="0",
        UNKERNEL_DATA_DISK=str(INSTALL / "alpine-data.img"),
    )
    try:
        process = subprocess.run(
            [NODE, "--experimental-wasm-jspi", "server.mjs"],
            cwd=SIDECAR,
            env=env,
            input="\n".join(messages) + "\n",
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=72,
        )
    except (OSError, subprocess.TimeoutExpired):
        raise PdfError("El lector aislado de PDF no terminó a tiempo.") from None
    check(process.returncode == 0, "Unkernel no terminó correctamente.")
    try:
        replies = {row["id"]: row["result"] for row in map(json.loads, process.stdout.splitlines())}
        values = []
        for identifier in range(1, 5):
            result = replies[identifier]
            check(not result["isError"], "Unkernel rechazó la extracción del PDF.")
            values.append(json.loads(result["content"][0]["text"]))
        run, status, output, reset = values
        check(run["exit_code"] == 0, "Poppler no pudo leer el PDF.")
        check(
            status["distro"] == "alpine"
            and not status["network_enabled"]
            and not status["host_fs_enabled"]
            and reset["reset"]
            and not reset["running"],
            "No se confirmó el aislamiento de Unkernel.",
        )
        check(re.fullmatch(r"[1-9][0-9]{0,8}", run["stdout"].strip()), "No se pudo confirmar el número de páginas.")
        pages = int(run["stdout"].strip())
        text = output["content"].strip()
        response_text = fit_response_text(text)
        return {
            "sha256": hashlib.sha256(pdf).hexdigest(),
            "pages": pages,
            "text": response_text,
            "truncated": pages > MAX_PAGES or output["truncated"] or response_text != text,
            "processing": "unkernel",
            "has_text": bool(text),
        }
    except (KeyError, IndexError, TypeError, ValueError):
        raise PdfError("Unkernel devolvió una respuesta inválida.") from None


def main():
    try:
        source = sys.stdin.buffer
        header = source.read(4)
        check(len(header) == 4, "Solicitud de PDF incompleta.")
        (size,) = struct.unpack("!I", header)
        check(0 < size <= MAX_PDF, "El PDF supera el límite de 8 MiB.")
        pdf = source.read(size)
        check(len(pdf) == size and pdf.startswith(b"%PDF-"), "El adjunto no es un PDF válido.")
        response = {"result": extract_pdf(pdf)}
    except PdfError as error:
        response = {"error": str(error)}
    except OSError:
        response = {"error": "No se pudo completar la solicitud al lector aislado."}
    data = json.dumps(response, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("!I", len(data)) + data)
    sys.stdout.buffer.flush()


if __name__ == "__main__":
    main()
