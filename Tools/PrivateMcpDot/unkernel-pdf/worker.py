#!/usr/bin/env python3
"""Socket-activated PDF extraction in a fresh, private Unkernel guest."""

import base64
import hashlib
import io
import json
import os
import re
import struct
import subprocess
import sys

from pathlib import Path
from tempfile import TemporaryFile

INSTALL = Path(os.environ.get("LADYBIRD_UNKERNEL_INSTALL", "/var/lib/ladybird-unkernel"))
SIDECAR = Path(
    os.environ.get("LADYBIRD_UNKERNEL_SIDECAR", str(Path(__file__).resolve().parents[1] / "UnkernelSandboxMCP"))
)
NODE = os.environ.get("LADYBIRD_UNKERNEL_NODE", "/usr/bin/node")
MAX_PDF = 8 * 1024 * 1024
MAX_PAGES = 50
MAX_OUTPUT_BYTES = 192 * 1024
# Keep JSON escaping and metadata below the gateway's 256 KiB frame limit.
MAX_JSON_TEXT_BYTES = 224 * 1024
PART_BYTES = 1024 * 1024
VISUAL_BATCH = 6
MAX_VISUAL_IMAGE = 220 * 1024
MAX_VISUAL_OUTPUT = 2 * 1024 * 1024
VISUAL_HEADER = b"VPDF"
PREVIEW_HEADER = b"VPIC"
PDF_INPUT_COMMAND = (
    'set -eu; umask 077; for part in /mnt/artifacts/inline/pdf-*.b64; do base64 -d "$part"; done > /tmp/input.pdf; '
)
PDF_VALIDATE_COMMAND = r"""
recovered=0
if ! pdfinfo /tmp/input.pdf >/tmp/pdfinfo.out 2>/tmp/pdfinfo.err; then
    if grep -Eiq 'incorrect password|password required' /tmp/pdfinfo.err; then
        printf 'pdf_password_required\n' >&2; exit 20
    fi
    if ! qpdf --warning-exit-0 /tmp/input.pdf /tmp/recovered.pdf 2>/tmp/qpdf.err; then
        printf 'pdf_structure_invalid\n' >&2; exit 21
    fi
    mv /tmp/recovered.pdf /tmp/input.pdf
    if ! pdfinfo /tmp/input.pdf >/tmp/pdfinfo.out 2>/tmp/pdfinfo.err; then
        printf 'pdf_structure_invalid\n' >&2; exit 21
    fi
    recovered=1
fi
pages=$(awk '/^Pages:/ {print $2}' /tmp/pdfinfo.out)
printf '%s:%s\n' "$pages" "$recovered"
"""
GUEST_COMMAND = (
    PDF_INPUT_COMMAND
    + PDF_VALIDATE_COMMAND
    + f"pdftotext -f 1 -l {MAX_PAGES} -enc UTF-8 -layout /tmp/input.pdf /mnt/out/result.txt"
)
VISUAL_COMMAND = (
    PDF_INPUT_COMMAND
    + PDF_VALIDATE_COMMAND
    + r"""
page=1
: > /mnt/out/pages.b64
while [ "$page" -le "$pages" ] && [ "$page" -le MAX_VISUAL_PAGES ]; do
    rendered=no
    for spec in 1850:78 1450:65 1100:50; do
        rm -f /tmp/page.jpg
        if pdftoppm -f "$page" -l "$page" -scale-to "${spec%:*}" -gray -jpeg -jpegopt "quality=${spec#*:},optimize=y" -singlefile /tmp/input.pdf /tmp/page &&
            [ -s /tmp/page.jpg ] && [ "$(wc -c </tmp/page.jpg)" -le MAX_VISUAL_BYTES ]; then
            rendered=yes
            break
        fi
    done
    if [ "$rendered" = no ]; then
        printf 'visual_raster_failed\n' >&2
        if [ "$page" -eq 1 ]; then exit 22; fi
        break
    fi
    base64 -w 0 /tmp/page.jpg >> /mnt/out/pages.b64
    printf '\n' >> /mnt/out/pages.b64
    page=$((page+1))
done
""".replace("MAX_VISUAL_PAGES", str(VISUAL_BATCH)).replace("MAX_VISUAL_BYTES", str(MAX_VISUAL_IMAGE))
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


def extract_pdf(pdf, *, visual=False):
    # Stream chunks through readonly inline files. No browser token enters this service.
    chunks = {
        f"pdf-{index:02d}.b64": base64.b64encode(pdf[offset : offset + PART_BYTES]).decode("ascii")
        for index, offset in enumerate(range(0, len(pdf), PART_BYTES))
    }
    messages = [
        call(
            1,
            "sandbox_exec",
            cmd="/bin/sh",
            args=["-c", VISUAL_COMMAND if visual else GUEST_COMMAND],
            files=chunks,
            timeout_ms=48_000 if visual else 35_000,
        ),
        call(2, "sandbox_status"),
        call(
            3,
            "sandbox_read_output",
            path="pages.b64" if visual else "result.txt",
            max_bytes=MAX_VISUAL_OUTPUT if visual else MAX_OUTPUT_BYTES,
        ),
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
        # Node writes synchronously to a regular file, so the sidecar's
        # explicit exit cannot drop buffered rows containing page images.
        with TemporaryFile(mode="w+", encoding="utf-8", errors="replace") as output:
            process = subprocess.run(
                [NODE, "--experimental-wasm-jspi", "server.mjs"],
                cwd=SIDECAR,
                env=env,
                input="\n".join(messages) + "\n",
                stdout=output,
                stderr=subprocess.PIPE,
                encoding="utf-8",
                errors="replace",
                timeout=72,
            )
            output.seek(0)
            replies_text = output.read()
    except (OSError, subprocess.TimeoutExpired):
        raise PdfError("El lector aislado de PDF no terminó a tiempo.") from None
    check(process.returncode == 0, "Unkernel no terminó correctamente.")
    try:
        replies = {row["id"]: row["result"] for row in map(json.loads, replies_text.splitlines())}
        values = []
        for identifier in range(1, 5):
            result = replies[identifier]
            if identifier == 1:
                check(not result["isError"], "El entorno aislado no completó la lectura a tiempo.")
                execution = json.loads(result["content"][0]["text"])
                if execution["exit_code"] != 0:
                    stderr = execution.get("stderr", "")
                    reasons = {
                        "pdf_password_required": "El PDF requiere contraseña para leer sus páginas.",
                        "pdf_structure_invalid": "No se pudo recuperar la estructura del PDF en el lector aislado.",
                        "visual_raster_failed": "Poppler no pudo convertir la página del PDF en una imagen.",
                    }
                    raise PdfError(
                        next(
                            (reason for marker, reason in reasons.items() if marker in stderr),
                            "Poppler no pudo leer el PDF en el entorno aislado.",
                        )
                    )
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
        metadata = re.fullmatch(r"([1-9][0-9]{0,8}):([01])", run["stdout"].strip())
        if metadata is None:
            raise PdfError("No se pudo confirmar el número de páginas.")
        pages = int(metadata[1])
        recovered = metadata[2] == "1"
        if visual:
            return {**render_result(pdf, pages, output), "recovered": recovered}
        text = output["content"].strip()
        response_text = fit_response_text(text)
        return {
            "sha256": hashlib.sha256(pdf).hexdigest(),
            "pages": pages,
            "text": response_text,
            "truncated": pages > MAX_PAGES or output["truncated"] or response_text != text,
            "processing": "unkernel",
            "has_text": bool(text),
            "needs_vision": not bool(text),
            "recovered": recovered,
        }
    except (KeyError, IndexError, TypeError, ValueError):
        raise PdfError("Unkernel devolvió una respuesta inválida.") from None


def render_result(pdf, pages, output):
    check(not output["truncated"], "La vista de páginas PDF quedó incompleta.")
    images = output["content"].splitlines()
    check(0 < len(images) <= min(pages, VISUAL_BATCH), "Unkernel no devolvió páginas para la lectura visual.")
    for image in images:
        binary = base64.b64decode(image, validate=True)
        check(
            len(binary) <= MAX_VISUAL_IMAGE and binary.startswith(b"\xff\xd8\xff") and binary.endswith(b"\xff\xd9"),
            "Unkernel devolvió una imagen de página inválida.",
        )
    return {
        "sha256": hashlib.sha256(pdf).hexdigest(),
        "pages": pages,
        "page_images": images,
        "truncated": pages > len(images),
        "processing": "unkernel",
        "mode": "visual",
    }


def contact_preview(result):
    from PIL import Image

    pages = []
    for data in result["page_images"][:2]:
        with Image.open(io.BytesIO(base64.b64decode(data))) as source:
            page = source.convert("RGB")
            page.thumbnail((1280, 1800))
            pages.append(page)
    width = sum(page.width for page in pages) + 12 * (len(pages) - 1)
    image = Image.new("RGB", (width, max(page.height for page in pages)), "white")
    left = 0
    for page in pages:
        image.paste(page, (left, 0))
        left += page.width + 12
    output = io.BytesIO()
    image.save(output, format="JPEG", quality=85, optimize=True)
    return {
        "sha256": result["sha256"],
        "mode": "preview",
        "preview_pages": len(pages),
        "preview": base64.b64encode(output.getvalue()).decode("ascii"),
    }


def main():
    try:
        source = sys.stdin.buffer
        header = source.read(4)
        preview = header == PREVIEW_HEADER
        visual = header == VISUAL_HEADER or preview
        if visual:
            header = source.read(4)
        check(len(header) == 4, "Solicitud de PDF incompleta.")
        (size,) = struct.unpack("!I", header)
        check(0 < size <= MAX_PDF, "El PDF supera el límite de 8 MiB.")
        pdf = source.read(size)
        check(len(pdf) == size and pdf.startswith(b"%PDF-"), "El adjunto no es un PDF válido.")
        result = extract_pdf(pdf, visual=visual)
        response = {"result": contact_preview(result) if preview else result}
    except PdfError as error:
        response = {"error": str(error)}
    except OSError:
        response = {"error": "No se pudo completar la solicitud al lector aislado."}
    data = json.dumps(response, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("!I", len(data)) + data)
    sys.stdout.buffer.flush()


if __name__ == "__main__":
    main()
