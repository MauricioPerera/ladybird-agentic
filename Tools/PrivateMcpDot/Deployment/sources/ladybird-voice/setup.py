"""Install only the pinned CPU build, off the browser's critical start path."""
import hashlib
import os
import shutil
import subprocess
import sys
import urllib.request
from pathlib import Path

REVISION = "d99838e261282b5198596c33d7a106ca66230ff0"
UPSTREAM = "https://huggingface.co/CohereLabs/cohere-transcribe-2.0-nano/resolve/"
ROOT = Path(__file__).resolve().parent
CACHE = Path("/data/ladybird-voice")


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def fetch_model():
    folder = CACHE / REVISION
    for line in (ROOT / "model.sha256").read_text().splitlines():
        expected, filename = line.split()
        path = folder / filename
        path.parent.mkdir(parents=True, exist_ok=True)
        if path.is_file() and digest(path) == expected:
            continue
        url = UPSTREAM + REVISION + "/" + filename
        staging = path.with_suffix(".download")
        try:
            with urllib.request.urlopen(url, timeout=90) as source, staging.open("wb") as dest:
                if not source.url.startswith("https://"):
                    raise ValueError("Unexpected model redirect")
                shutil.copyfileobj(source, dest, length=1024 * 1024)
            if digest(staging) != expected:
                raise ValueError("Model checksum mismatch")
            staging.replace(path)
        finally:
            staging.unlink(missing_ok=True)
    return folder


def runtime():
    lock = ROOT / "cpu.lock"
    env = CACHE / ("cp312-" + digest(lock)[:16])
    python = env / "bin/python"
    complete = env / "complete"
    if not complete.exists() or not python.exists():
        if sys.version_info[:2] != (3, 12) or shutil.disk_usage(CACHE).free < 3 * 1024**3:
            raise RuntimeError("Insufficient space or incompatible Python")
        subprocess.run([sys.executable, "-Im", "venv", "--clear", str(env)], check=True, timeout=90)
        subprocess.run([str(python), "-Im", "pip", "--isolated", "--disable-pip-version-check",
                        "install", "--no-compile", "--no-cache-dir", "--no-index", "--no-deps",
                        "--only-binary=:all:", "--require-hashes", "-q", "-r", str(lock)],
                       check=True, timeout=900)
        subprocess.run([str(python), "-Im", "pip", "check"], check=True, timeout=45)
        complete.touch()
    return python


if __name__ == "__main__":
    os.umask(0o077)
    try:
        python = runtime()
        folder = fetch_model()
        os.execve(python, [str(python), "-IBu", str(ROOT / "server.py"), str(folder)],
                  dict(PATH="/usr/bin:/bin", LANG="C.UTF-8", HOME=str(CACHE),
                       HF_HUB_DISABLE_TELEMETRY="1", HF_HUB_OFFLINE="1", HF_HUB_DISABLE_XET="1",
                       TOKENIZERS_PARALLELISM="false", OPENBLAS_NUM_THREADS="1",
                       MKL_NUM_THREADS="2", OMP_NUM_THREADS="2"))
    except Exception as error:
        print("Nano unavailable", type(error).__name__, flush=True)
        sys.exit(1)
