"""Share the installation's existing identity without changing account or browser state."""

import argparse
import json
import os
import re
import shlex
import stat
import subprocess
import sys
import tempfile

from pathlib import Path

KEYS = ("LADYBIRD_PUBLIC_ORIGIN", "LADYBIRD_DOT_OWNER")
CONFIGURATION = Path("etc/ladybird-private-ui/instance.env")
RUNTIME = Path("usr/local/libexec/ladybird-private-ui/instance_config.py")
SERVICES = ("ladybird-private-mcp-gateway", "codex-webhook", "ladybird-dot-forwarder")
CHECK = "/usr/bin/python3 -I -B /usr/local/libexec/ladybird-private-ui/instance_config.py check-env"
DROPIN = "[Service]\nEnvironmentFile=/etc/ladybird-private-ui/instance.env\nExecStartPre=" + CHECK + "\n"


def validate(identity):
    origin, owner = (identity.get(key, "") for key in KEYS)
    label = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
    if not re.fullmatch(r"https://" + label + r"(?:\." + label + r")+", origin) or len(origin) > 261:
        raise ValueError("Configure a valid HTTPS instance origin without a path or port")
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,63}", owner):
        raise ValueError(
            "Configure the existing local operator identity (1-64 letters, digits, dots, dashes or underscores)"
        )
    return {KEYS[0]: origin, KEYS[1]: owner}


def read_identity(path):
    """Read two non-secret settings; never execute an environment file."""
    result = {}
    if not path.exists():
        return result
    for line in path.read_text().splitlines():
        match = re.match(r"^\s*(LADYBIRD_PUBLIC_ORIGIN|LADYBIRD_DOT_OWNER)\s*=(.*)$", line)
        if not match:
            continue
        key, raw = match.groups()
        words = shlex.split(raw, comments=True)
        if key in result or len(words) != 1:
            raise ValueError("Ambiguous or empty instance identity setting")
        result[key] = words[0]
    return result


def running_identity(service):
    """Import only the configured identity, not credentials or browser data."""

    def pid():
        result = subprocess.run(
            ["systemctl", "show", service, "-p", "MainPID", "--value"], capture_output=True, text=True, check=False
        )
        if result.returncode or not result.stdout.strip().isdigit():
            return 0
        return int(result.stdout.strip())

    selected = pid()
    if not selected:
        return {}
    process = Path("/proc") / str(selected)

    def generation():
        metadata = process.stat()
        started = (process / "stat").read_text().rsplit(")", 1)[1].split()[19]
        return metadata.st_uid, metadata.st_gid, started

    before = generation()
    try:
        data = (process / "environ").read_bytes()
    except PermissionError:
        # Rootless systemd need not grant CAP_SYS_PTRACE. Read as the original
        # service UID and emit only the two identity settings, never its full
        # environment. The verified release may itself be in a private root
        # staging directory, so this small reader has no import/path dependency.
        reader = """import json,pathlib,sys
keys=('LADYBIRD_PUBLIC_ORIGIN','LADYBIRD_DOT_OWNER')
result={}
for item in (pathlib.Path('/proc')/sys.argv[1]/'environ').read_bytes().split(b'\\0'):
 key,separator,value=item.partition(b'=')
 if separator and key in tuple(name.encode() for name in keys):
  result[key.decode('ascii')]=value.decode('utf-8')
print(json.dumps(result))
"""
        reply = subprocess.run(
            ["/usr/bin/python3", "-I", "-B", "-c", reader, str(selected)],
            user=before[0],
            group=before[1],
            extra_groups=[],
            cwd="/",
            env={"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"},
            check=True,
            capture_output=True,
            text=True,
            timeout=15,
        )
        identity = json.loads(reply.stdout)
        if (
            not isinstance(identity, dict)
            or not set(identity).issubset(KEYS)
            or not all(isinstance(value, str) for value in identity.values())
        ):
            raise ValueError("Invalid service identity response") from None
    else:
        identity = {}
        for item in data.split(b"\0"):
            key, separator, value = item.partition(b"=")
            if separator and key in tuple(name.encode() for name in KEYS):
                identity[key.decode("ascii")] = value.decode("utf-8")
    if pid() != selected or generation() != before:
        raise ValueError("Service changed during identity discovery; configuration was not modified")
    return identity


def safe_path(path):
    if any(parent.is_symlink() for parent in (path, *path.parents)):
        raise ValueError("Refuse a symlink in an instance configuration path")
    if path.exists() and not path.is_file():
        raise ValueError("Instance configuration target is not a regular file")


def atomic_write(path, data, mode, ownership=None):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(prefix=".instance-", dir=path.parent)
    temporary = Path(name)
    try:
        with os.fdopen(fd, "wb") as output:
            output.write(data)
            output.flush()
            os.fsync(output.fileno())
        temporary.chmod(mode)
        if ownership is not None:
            os.chown(temporary, *ownership)
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def configure(root, supplied=None, live=()):
    root = Path(os.path.abspath(root))
    configuration = root / CONFIGURATION
    sources = []
    for relative in (
        CONFIGURATION,
        Path("etc/ladybird-private-ui/gateway.env"),
        Path("etc/ladybird-private-ui/connector.env"),
    ):
        path = root / relative
        safe_path(path)
        sources.append(read_identity(path))
    sources.extend(live)
    sources.append(supplied or {})
    selected = {}
    for key in KEYS:
        values = {source[key] for source in sources if key in source}
        if len(values) > 1:
            raise ValueError("Instance identity conflicts with existing configuration; no files were changed")
        if values:
            selected[key] = values.pop()
    identity = validate(selected)
    existing = configuration.read_bytes() if configuration.exists() else b""
    missing = {key: value for key, value in identity.items() if key not in sources[0]}
    updated = existing
    if missing:
        if updated and not updated.endswith(b"\n"):
            updated += b"\n"
        updated += "".join(key + "=" + value + "\n" for key, value in missing.items()).encode()
    plan = [(configuration, updated, 0o600), (root / RUNTIME, Path(__file__).read_bytes(), 0o644)]
    for service in SERVICES:
        path = root / "etc/systemd/system" / (service + ".service.d/80-instance-environment.conf")
        safe_path(path)
        if path.exists() and path.read_text() != DROPIN:
            raise ValueError("Managed instance drop-in was customized; no files were changed")
        unit = root / "etc/systemd/system" / (service + ".service")
        if not path.exists() and unit.is_file():
            text = unit.read_text()
            if "EnvironmentFile=/etc/ladybird-private-ui/instance.env\n" in text and CHECK in text:
                continue
        plan.append((path, DROPIN.encode(), 0o644))
    backups = {}
    for path, _data, mode in plan:
        safe_path(path)
        old = path.read_bytes() if path.exists() else None
        metadata = path.stat() if old is not None else None
        backups[path] = (
            old,
            stat.S_IMODE(metadata.st_mode) if metadata else mode,
            (metadata.st_uid, metadata.st_gid) if metadata else None,
        )
    applied = []
    try:
        for path, data, mode in plan:
            old, previous_mode, ownership = backups[path]
            if (path.read_bytes() if path.exists() else None) != old:
                raise RuntimeError("Configuration changed during the update; refuse to overwrite it")
            if old == data:
                continue
            atomic_write(path, data, previous_mode if old is not None else mode, ownership)
            applied.append((path, data))
    except BaseException:
        for path, written in reversed(applied):
            if path.read_bytes() != written:
                raise RuntimeError("Later configuration change detected; refuse a blind rollback") from None
            old, mode, ownership = backups[path]
            if old is None:
                path.unlink()
            else:
                atomic_write(path, old, mode, ownership)
        raise
    return [str(path.relative_to(root)) for path, _ in applied]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("check-env", help="Fail before service startup if the shared identity is incomplete")
    update = commands.add_parser("update", help="Migrate only shared instance configuration; never restart services")
    update.add_argument("--root", type=Path, default=Path("/"))
    update.add_argument("--origin")
    update.add_argument("--owner")
    args = parser.parse_args()
    try:
        if args.command == "check-env":
            validate(os.environ)
            return 0
        root = Path(os.path.abspath(args.root))
        if not root.is_dir():
            raise ValueError("The destination root must already exist")
        live = []
        if root == Path("/"):
            if os.geteuid() != 0:
                raise ValueError("Run the instance configuration update with sudo")
            live = [running_identity(service) for service in ("codex-webhook", "ladybird-private-mcp-gateway")]
        supplied = {key: value for key, value in zip(KEYS, (args.origin, args.owner)) if value is not None}
        print(json.dumps({"changed": configure(root, supplied, live), "services_restarted": False}))
        return 0
    except (OSError, ValueError, RuntimeError) as error:
        print("Instance configuration: " + str(error), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
