"""Local CPU inference. The only request is a bounded mono PCM WAV, never a URL."""
import ctypes
import errno
import io
import os
from pathlib import Path
import pwd
import signal
import socket
import struct
import sys
import wave

SOCKET = Path("/run/ladybird-voice/nano.sock")
RATE = 16000
MAX_AUDIO = RATE * 1800
MAX_TEXT = 238000


def offline():
    # The installer has already exited. This process only accepts local connections.
    lib = ctypes.CDLL("libseccomp.so.2")
    lib.seccomp_init.restype = ctypes.c_void_p
    ctx = ctypes.c_void_p(lib.seccomp_init(0x7FFF0000))  # SCMP_ACT_ALLOW
    if not ctx:
        raise RuntimeError("seccomp")
    try:
        for name in (b"connect", b"sendto", b"sendmsg", b"sendmmsg"):
            # write() on a connected Unix stream is sufficient for the response.
            number = lib.seccomp_syscall_resolve_name(name)
            if number < 0 or lib.seccomp_rule_add(ctx, 0x50000 | errno.EPERM, number, 0):
                raise RuntimeError("seccomp rule")
        if lib.seccomp_load(ctx):
            raise RuntimeError("seccomp load")
    finally:
        lib.seccomp_release(ctx)


def samples(data):
    with wave.open(io.BytesIO(data), "rb") as wav:
        if (wav.getnchannels(), wav.getframerate(), wav.getsampwidth()) != (1, RATE, 2):
            raise ValueError("Invalid format")
        count = wav.getnframes()
        if not 0 < count <= MAX_AUDIO:
            raise ValueError("Invalid duration")
        raw = wav.readframes(count)
        if len(raw) != count * 2:
            raise ValueError("Short WAV")
        return raw


def load(folder):
    import numpy as np
    import torch
    from transformers import AutoModelForSpeechSeq2Seq, AutoProcessor
    torch.set_num_threads(2)
    torch.set_num_interop_threads(1)
    flags = Path("/proc/cpuinfo").read_text().split("flags", 1)[-1].splitlines()[0].split()
    dtype = torch.bfloat16 if "avx512_bf16" in flags else torch.float32
    processor = AutoProcessor.from_pretrained(folder, local_files_only=True, trust_remote_code=False)
    model = AutoModelForSpeechSeq2Seq.from_pretrained(
        folder, local_files_only=True, trust_remote_code=False, dtype=dtype, use_safetensors=True
    ).eval()

    @torch.inference_mode()
    def transcribe(raw):
        audio = np.frombuffer(raw, dtype="<i2").astype("float32") / 32768.0
        inputs = processor.apply_transcription_request(audio, language=None).to("cpu", dtype=dtype)
        index = inputs["audio_chunk_index"]
        # Let the official processor merge overlapping segments, but only run
        # one encoder/decoder chunk in RAM at a time on a CPU-only VPS.
        rows = []
        for i in range(len(index)):
            batch = {k: v[i:i+1] for k, v in inputs.items() if k != "audio_chunk_index"}
            rows.append(model.generate(**batch)[0])
        output = torch.nn.utils.rnn.pad_sequence(
            rows, batch_first=True, padding_value=processor.tokenizer.pad_token_id or 0)
        return processor.decode(output, skip_special_tokens=True, audio_chunk_index=index)[0].strip()

    return transcribe


def handle(peer, allowed, transcribe):
    uid = struct.unpack("3i", peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))[1]
    if uid not in allowed:
        return
    peer.settimeout(15)
    with peer.makefile("rb") as stream:
        size, = struct.unpack("!I", stream.read(4))
        if not 44 < size <= MAX_AUDIO * 2 + 256:
            return
        data = stream.read(size)
        if len(data) != size:
            return
        raw = samples(data)
    signal.alarm(min(900, 45 + len(raw) // (RATE * 4)))
    try:
        result = transcribe(raw).encode("utf8")
    finally:
        signal.alarm(0)
    if not result or len(result) > MAX_TEXT:
        return
    # write() is allowed only on descriptors this worker already holds.
    signal.alarm(10)
    peer.setblocking(True)
    payload = memoryview(struct.pack("!I", len(result)) + result)
    while payload:
        payload = payload[os.write(peer.fileno(), payload):]


def serve(folder):
    allowed = {pwd.getpwnam(user).pw_uid for user in ("lbfolio", "ladybird-ui")}
    SOCKET.unlink(missing_ok=True)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as server:
        server.bind(str(SOCKET))
        offline()
        transcribe = load(folder)
        SOCKET.chmod(0o666)
        server.listen(2)
        SOCKET.with_name("ready").touch()
        print("Cohere Nano ready, local CPU", flush=True)
        while True:
            peer, _ = server.accept()
            with peer:
                signal.alarm(45)
                try:
                    handle(peer, allowed, transcribe)
                except Exception as error:
                    print("Nano request failed", type(error).__name__, flush=True)
                finally:
                    signal.alarm(0)


if __name__ == "__main__":
    serve(sys.argv[1])
