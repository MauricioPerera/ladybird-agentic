"""Private request to the optional Nano worker. Empty means use local Whisper."""
import socket
import struct

SOCKET = "/run/ladybird-voice/nano.sock"


def transcribe(wav):
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as peer:
            peer.settimeout(5)
            peer.connect(SOCKET)
            peer.sendall(struct.pack("!I", len(wav)))
            peer.sendall(wav)
            peer.settimeout(min(905, 50 + len(wav) // 64000))
            with peer.makefile("rb") as stream:
                length, = struct.unpack("!I", stream.read(4))
                if 0 < length <= 238000:
                    raw = stream.read(length)
                    if len(raw) == length:
                        return raw.decode("utf8").strip()
    except (OSError, ValueError, struct.error):
        pass
    return ""
