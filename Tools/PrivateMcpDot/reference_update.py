"""Verified reference-code releases; user data is backed up, never rolled back."""

import argparse
import contextlib
import errno
import gzip
import hashlib
import importlib.util
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.request

from pathlib import Path

RUNTIME = Path("usr/local/libexec/ladybird-private-ui")
MANIFEST = RUNTIME / "reference-manifest.json"
NATIVE = RUNTIME / "native"
SKILLS = RUNTIME / "native-skills"
PROFILE = Path("var/lib/ladybird-ui/profile")
PREFIXES = (RUNTIME, Path("etc/systemd/system"), Path("etc/nginx/snippets"))
PROTECTED = (
    "var/lib/ladybird-ui/profile",
    "var/lib/ladybird-permissions",
    "var/lib/ladybird-auth",
    "var/lib/codex-webhook",
    "var/lib/ladybird-dot-forwarder",
    "var/lib/ladybird-archives",
    "var/lib/ladybird-whatsapp-links",
    "etc/ladybird-private-ui",
)
SERVICES = (
    "ladybird-dot-forwarder.service",
    "codex-webhook-worker.service",
    "ladybird-whatsapp-tools.socket",
    "ladybird-private-mcp-gateway.service",
    "ladybird-event-delivery.socket",
    "codex-webhook.service",
    "ladybird-private-browser.service",
)
START_ORDER = (
    "ladybird-private-browser.service",
    "ladybird-event-delivery.socket",
    "ladybird-private-mcp-gateway.service",
    "ladybird-whatsapp-tools.socket",
    "codex-webhook.service",
    "codex-webhook-worker.service",
    "ladybird-dot-forwarder.service",
)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def file_sha(path):
    digest = hashlib.sha256()
    with path.open("rb") as source:
        while block := source.read(1024 * 1024):
            digest.update(block)
    return digest.hexdigest()


def managed(name):
    path = Path(name)
    return (
        name == path.as_posix()
        and not path.is_absolute()
        and ".." not in path.parts
        and path != MANIFEST
        and any(path.is_relative_to(prefix) and path != prefix for prefix in PREFIXES)
        and (
            not path.is_relative_to("etc/systemd/system")
            or path.relative_to("etc/systemd/system").parts[0].startswith(("ladybird-", "codex-webhook"))
        )
        and (not path.is_relative_to("etc/nginx/snippets") or path.name.startswith("ladybird-"))
        and not path.is_relative_to(NATIVE)
        and path != RUNTIME / "DOT-TASK.md"
        and "node_modules" not in path.parts
        and "viewer-venv" not in path.parts
        and path.name != "ladybird-attachment-link-secret.nginx.conf"
    )


def safe(path):
    if any(item.is_symlink() for item in (path, *path.parents)):
        raise ValueError("Refuse a link in a managed path")
    if path.exists() and not path.is_file():
        raise ValueError("Managed path is not a regular file")


def read(path):
    safe(path)
    return path.read_bytes() if path.exists() else None


def atomic_write(path, data, expected, mode, ownership=None):
    if read(path) != expected:
        raise ValueError("Managed code was modified concurrently")
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(prefix=".reference-update-", dir=path.parent)
    temporary = Path(name)
    try:
        with os.fdopen(fd, "wb") as output:
            output.write(data)
            output.flush()
            os.fsync(output.fileno())
        temporary.chmod(mode)
        if ownership is not None:
            os.chown(temporary, *ownership)
        if read(path) != expected:
            raise ValueError("Managed code was modified concurrently")
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def native_manifest(root):
    if root.is_symlink() or not root.is_dir():
        raise ValueError("Native package must be a real directory")
    values = {}
    for parent, directories, files in os.walk(root, followlinks=False):
        for name in directories + files:
            path = Path(parent) / name
            relative = path.relative_to(root).as_posix()
            metadata = path.lstat()
            if path.is_symlink():
                target = os.readlink(path)
                if Path(target).is_absolute() or not path.resolve().is_relative_to(root.resolve()):
                    raise ValueError("Native package link escapes its own tree")
                values[relative] = {"link": target}
            elif path.is_file():
                mode = stat.S_IMODE(metadata.st_mode)
                if mode & 0o7022:
                    raise ValueError("Native package has unsafe writable/set-id files")
                values[relative] = {"sha256": file_sha(path), "mode": mode}
            elif path.is_dir() and stat.S_IMODE(metadata.st_mode) & 0o0022:
                raise ValueError("Native package has writable directories")
            elif not path.is_dir():
                raise ValueError("Unsupported native package entry")
    for name in ("AppRun", "usr/bin/Ladybird", "usr/libexec/Hub"):
        path = root / name
        if not path.is_file() or not path.stat().st_mode & 0o111 or (name != "AppRun" and path.is_symlink()):
            raise ValueError("Native package is incomplete")
    return {"sha256": sha(json.dumps(values, sort_keys=True).encode()), "entries": values}


def install_native_payload(root, source):
    # Package only the caller's reviewed extracted browser, never any profile.
    destination = root / NATIVE
    if destination.resolve().is_relative_to(source.resolve()) or source.resolve().is_relative_to(destination.resolve()):
        raise ValueError("Native source and destination overlap")
    expected = native_manifest(source)
    for entry in expected["entries"].values():
        if "mode" in entry:
            entry["mode"] = 0o755 if entry["mode"] & 0o111 else 0o644
    expected["sha256"] = sha(json.dumps(expected["entries"], sort_keys=True).encode())
    if destination.exists():
        raise ValueError("The staging root already contains a native package")
    shutil.copytree(source, destination, symlinks=True)
    # Canonical code permissions belong to this new copy, not to its source or
    # to user state. Private build directories must not strand the service UID.
    for parent, _directories, files in os.walk(destination, followlinks=False):
        Path(parent).chmod(0o755)
        for name in files:
            path = Path(parent) / name
            if not path.is_symlink():
                path.chmod(expected["entries"][path.relative_to(destination).as_posix()]["mode"])
    if native_manifest(destination) != expected:
        raise ValueError("Native package changed during staging")
    environment = root / RUNTIME / "native-runtime.env"
    environment.write_text("LADYBIRD_EXECUTABLE=/usr/local/libexec/ladybird-private-ui/native/AppRun\n")
    environment.chmod(0o644)


def write_manifest(root, revision):
    files = {}
    for prefix in PREFIXES:
        directory = root / prefix
        if not directory.exists():
            continue
        for parent, directories, names in os.walk(directory, followlinks=False):
            directories[:] = [
                name
                for name in directories
                if name not in ("node_modules", "viewer-venv", "__pycache__") and Path(parent) / name != root / NATIVE
            ]
            for name in names:
                path = Path(parent) / name
                relative = path.relative_to(root).as_posix()
                if not managed(relative):
                    continue
                data = read(path)
                files[relative] = {"sha256": sha(data), "mode": stat.S_IMODE(path.stat().st_mode)}
    value = {"version": 1, "revision": revision, "files": files}
    if (root / NATIVE).exists():
        value["native"] = native_manifest(root / NATIVE)
    path = root / MANIFEST
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, sort_keys=True, indent=2) + "\n")
    path.chmod(0o644)
    return value


def release_manifest(root, *, verify=True):
    data = read(root / MANIFEST)
    if data is None:
        raise ValueError("Release manifest is missing")
    value = json.loads(data)
    if (
        value.get("version") != 1
        or not isinstance(value.get("files"), dict)
        or not value["files"]
        or set(value) - {"version", "revision", "files", "native"}
        or not isinstance(value.get("revision"), str)
        or not re.fullmatch(r"[A-Za-z0-9_.-]{1,80}", value["revision"])
    ):
        raise ValueError("Invalid reference release manifest")
    for name, row in value["files"].items():
        if not managed(name) or set(row) != {"sha256", "mode"}:
            raise ValueError("Invalid managed path in release")
        if not re.fullmatch(r"[0-9a-f]{64}", str(row["sha256"])) or row["mode"] not in (0o644, 0o755):
            raise ValueError("Invalid release digest or file mode")
        if verify:
            data = read(root / name)
            if data is None or sha(data) != row["sha256"]:
                raise ValueError("Release digest mismatch: " + name)
    if verify and "native" in value and native_manifest(root / NATIVE) != value["native"]:
        raise ValueError("Native release digest mismatch")
    return value


def bundle_release(root, output):
    manifest = release_manifest(root)
    names = set(manifest["files"]) | {MANIFEST.as_posix()}
    if "native" in manifest:
        names.update((NATIVE / relative).as_posix() for relative in manifest["native"]["entries"])

    def metadata(info):
        info.uid = info.gid = 0
        info.uname = info.gname = ""
        info.mtime = 0
        return info

    with output.open("xb") as raw, gzip.GzipFile(fileobj=raw, mode="wb", filename="", mtime=0) as compressed:
        with tarfile.open(fileobj=compressed, mode="w") as archive:
            for name in sorted(names):
                archive.add(root / name, arcname=name, recursive=False, filter=metadata)
    return {"revision": manifest["revision"], "sha256": file_sha(output)}


def unpack_release(archive, expected_sha, destination):
    if not re.fullmatch(r"[0-9a-f]{64}", expected_sha) or file_sha(archive) != expected_sha:
        raise ValueError("Release archive digest mismatch")
    if not hasattr(tarfile, "data_filter"):
        raise ValueError("A security-patched Python with tarfile.data_filter is required")
    if any(path.is_symlink() for path in (destination, *destination.parents)):
        raise ValueError("Refuse a link in the release extraction path")
    if destination.exists() and any(destination.iterdir()):
        raise ValueError("Release extraction directory must be empty")
    destination.mkdir(parents=True, exist_ok=True, mode=0o700)
    with tarfile.open(archive, mode="r:gz") as source:
        members = source.getmembers()
        if len(members) > 100_000 or sum(item.size for item in members) > 8 * 1024**3:
            raise ValueError("Reference release exceeds its extraction limit")
        names = [item.name for item in members]
        if len(set(names)) != len(names):
            raise ValueError("Duplicate release archive member")
        for item in members:
            name = Path(item.name)
            if name.as_posix() != item.name or name.is_absolute() or ".." in name.parts:
                raise ValueError("Non-canonical release archive path")
            if not (managed(item.name) or name == MANIFEST or name.is_relative_to(NATIVE)):
                raise ValueError("Archive contains an unmanaged path")
            if not item.isfile() and not (item.issym() and name.is_relative_to(NATIVE)):
                raise ValueError("Unsupported release archive entry")
        source.extractall(destination, members=members, filter="data")
    value = release_manifest(destination)
    # Tar creates intermediate directories using the caller's umask. These
    # contain verified code only; keep the staging root private while making
    # the code's descendants traversable by the eventual service account.
    for parent, _directories, _files in os.walk(destination, followlinks=False):
        if Path(parent) != destination:
            Path(parent).chmod(0o755)
    return value


def transient_profile_socket(profile, path):
    """Only the native, unbound IPC endpoint; never unlink it or follow links.

    Profile::Paths puts runtime beside an explicit --profile-path. A killed
    browser can leave its AF_UNIX node after the original services have stopped.
    It has no persistent payload and cannot be copied by shutil. An endpoint
    still present in the kernel means an owner is alive: fail closed instead.
    """
    if path != profile / "runtime/Ladybird.socket":
        return False
    before = path.lstat()
    if not stat.S_ISSOCK(before.st_mode):
        return False
    if profile.is_symlink() or before.st_uid != profile.stat().st_uid:
        raise ValueError("Unexpected profile IPC socket owner")
    if before.st_nlink != 1:
        raise ValueError("Linked profile IPC socket is unsupported")
    try:
        entries = Path("/proc/net/unix").read_bytes().splitlines()[1:]
    except OSError as error:
        raise ValueError("Profile IPC state unavailable") from error
    names = {os.fsencode(path), os.fsencode(path.resolve())}
    for line in entries:
        fields = line.split(None, 7)
        if len(fields) == 8 and fields[7] in names:
            raise ValueError("Active profile IPC socket; stop its original owner first")
    if path.lstat() != before:
        raise ValueError("Profile IPC socket changed during validation")
    return True


def inventory(root, *, omit_profile_socket=False):
    """Opaque fingerprints and metadata. Never follow a user-data link."""
    rows = {}
    if not root.exists():
        return rows
    pending = [root]
    while pending:
        directory = pending.pop()
        for path in directory.iterdir():
            metadata = path.lstat()
            name = path.relative_to(root).as_posix()
            if omit_profile_socket and transient_profile_socket(root, path):
                continue
            if path.is_symlink():
                rows[name] = ("link", os.readlink(path))
            elif path.is_dir():
                pending.append(path)
            elif path.is_file():
                rows[name] = (
                    file_sha(path),
                    stat.S_IMODE(metadata.st_mode),
                    metadata.st_mtime_ns,
                    metadata.st_uid,
                    metadata.st_gid,
                )
            else:
                raise ValueError("Unsupported entry in protected state")
    return rows


def protected_state(root, exclusions=()):
    for name in exclusions:
        if name == "etc/ladybird-private-ui/instance.env":
            continue
        path = Path(name)
        skill_root = PROFILE / "data/skills"
        if not path.is_relative_to(skill_root) or ".." in path.parts or len(path.relative_to(skill_root).parts) < 2:
            raise ValueError("Only shared identity and verified packaged skill assets may be migrated")
    result = {name: inventory(root / name, omit_profile_socket=Path(name) == PROFILE) for name in PROTECTED}
    for excluded in exclusions:
        for name, rows in result.items():
            relative = Path(excluded)
            if relative.is_relative_to(name):
                rows.pop(relative.relative_to(name).as_posix(), None)
    return result


def backup_protected(root, backup):
    omitted = set()
    for relative in PROTECTED:
        source = root / relative
        if source.exists():
            if source.is_symlink():
                raise ValueError("Protected state root is a link")
            target = backup / "userdata" / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            omit_socket = Path(relative) == PROFILE

            def ignore(parent, names, *, profile=source, exclude_socket=omit_socket):
                ignored = set()
                for name in names:
                    path = Path(parent) / name
                    if exclude_socket and transient_profile_socket(profile, path):
                        ignored.add(name)
                        omitted.add(path.relative_to(root).as_posix())
                return ignored

            shutil.copytree(source, target, symlinks=True, copy_function=shutil.copy2, ignore=ignore)
            # copy2 preserves times and mode, not ownership. A root-run cold
            # backup must retain the service account's UID/GID too.
            copy_ownership(source, target, omit_profile_socket=omit_socket)
            if inventory(source, omit_profile_socket=omit_socket) != inventory(target):
                raise ValueError("Protected backup did not preserve data and metadata")
    return sorted(omitted)


def copy_ownership(source, target, *, omit_profile_socket=False):
    for parent, directories, files in os.walk(source, followlinks=False):
        for item in [Path(parent), *(Path(parent) / name for name in directories + files)]:
            if omit_profile_socket and transient_profile_socket(source, item):
                continue
            metadata = item.lstat()
            copied = target / item.relative_to(source)
            os.chown(copied, metadata.st_uid, metadata.st_gid, follow_symlinks=False)
            if not item.is_symlink():
                copied.chmod(stat.S_IMODE(metadata.st_mode))


def save_json(path, value):
    data = (json.dumps(value, sort_keys=True, indent=2) + "\n").encode()
    atomic_write(path, data, read(path), 0o600)


def prepare_entries(root, release, previous):
    desired = release_manifest(release)
    if (root / MANIFEST).exists():
        baseline = release_manifest(root, verify=False)
    elif previous is not None:
        baseline = release_manifest(previous)
    else:
        raise ValueError("Legacy installations require their matching previous release")
    retained_configuration = set()
    for name, row in baseline["files"].items():
        data = read(root / name)
        if data is None or sha(data) != row["sha256"]:
            # Keep an operator's deployment setting when this release has no
            # change to that same upstream file. A changed upstream file needs
            # an explicit integration; never silently replace or merge it.
            configuration = Path(name).is_relative_to("etc/systemd/system") or Path(name).is_relative_to(
                "etc/nginx/snippets"
            )
            if data is not None and configuration and desired["files"].get(name) == row:
                retained_configuration.add(name)
                continue
            raise ValueError("Managed file was modified; preserve custom integration: " + name)
    if "native" in baseline:
        if "native" not in desired:
            raise ValueError("A complete native release is required; refuse a mixed browser version")
        if native_manifest(root / NATIVE) != baseline["native"]:
            raise ValueError("Installed native package was modified")
    entries = []
    for name, row in desired["files"].items():
        if name in retained_configuration:
            continue
        path = root / name
        old, data = read(path), read(release / name)
        if old == data:
            continue
        if old is not None and name not in baseline["files"]:
            raise ValueError("New managed path conflicts with an existing local file: " + name)
        if data is None or sha(data) != row["sha256"]:
            raise ValueError("Release changed during preparation")
        metadata = path.stat() if old is not None else None
        entries.append(
            {
                "name": name,
                "old": old,
                "new": data,
                "mode": row["mode"],
                "old_mode": stat.S_IMODE(metadata.st_mode) if metadata else row["mode"],
                "ownership": (metadata.st_uid, metadata.st_gid) if metadata else None,
                "mtime_ns": metadata.st_mtime_ns if metadata else None,
            }
        )
    manifest_bytes = (release / MANIFEST).read_bytes()
    if read(root / MANIFEST) != manifest_bytes:
        metadata = (root / MANIFEST).stat() if (root / MANIFEST).exists() else None
        entries.append(
            {
                "name": MANIFEST.as_posix(),
                "old": read(root / MANIFEST),
                "new": manifest_bytes,
                "mode": 0o644,
                "old_mode": stat.S_IMODE(metadata.st_mode) if metadata else 0o644,
                "ownership": (metadata.st_uid, metadata.st_gid) if metadata else None,
                "mtime_ns": metadata.st_mtime_ns if metadata else None,
            }
        )
    return entries, desired, baseline, {name: file_sha(root / name) for name in sorted(retained_configuration)}


def identity_entries(root, release, manifest):
    """Reuse the existing migration on a private shadow, never on live state."""
    helper_path = release / RUNTIME / "instance_config.py"
    if not helper_path.exists():
        return []  # Small filesystem contract fixtures have no full installer.
    helper_name = (RUNTIME / "instance_config.py").as_posix()
    if helper_name not in manifest["files"]:
        raise ValueError("Identity helper is not in the verified release")
    helper_data = read(helper_path)
    if helper_data is None or sha(helper_data) != manifest["files"][helper_name]["sha256"]:
        raise ValueError("Identity helper changed during preparation")
    spec = importlib.util.spec_from_file_location("reference_instance_config", helper_path)
    if spec is None or spec.loader is None:
        raise ValueError("Cannot load the verified identity migration")
    helper = importlib.util.module_from_spec(spec)
    exec(compile(helper_data, str(helper_path), "exec"), vars(helper))
    sources = (
        helper.CONFIGURATION,
        Path("etc/ladybird-private-ui/gateway.env"),
        Path("etc/ladybird-private-ui/connector.env"),
    )
    candidates = []
    for name in sources:
        helper.safe_path(root / name)
        candidates.append(helper.read_identity(root / name))
    if root == Path("/"):
        candidates.extend(helper.running_identity(name) for name in ("codex-webhook", "ladybird-private-mcp-gateway"))
    selected = {}
    for key in helper.KEYS:
        values = {item[key] for item in candidates if key in item}
        if len(values) > 1:
            raise ValueError("Existing instance identities conflict; no files were changed")
        if values:
            selected[key] = values.pop()
    selected = helper.validate(selected)
    names = [
        helper.CONFIGURATION,
        *(Path("etc/systemd/system") / (name + ".service.d/80-instance-environment.conf") for name in helper.SERVICES),
    ]
    with tempfile.TemporaryDirectory(prefix=".reference-identity-", dir=root / RUNTIME.parent) as temporary:
        shadow = Path(temporary)
        for name in (*sources, *names):
            data = read(root / name)
            if data is not None:
                path = shadow / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(data)
                path.chmod(0o600)
        for service in helper.SERVICES:
            name = Path("etc/systemd/system") / (service + ".service")
            source = release / name if name.as_posix() in manifest["files"] else root / name
            data = read(source)
            if data is not None:
                path = shadow / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(data)
        helper.configure(shadow, selected)
        entries = []
        for name in names:
            old, new = read(root / name), read(shadow / name)
            if old == new:
                continue
            if new is None:
                raise ValueError("The identity migration cannot remove configuration")
            metadata = (root / name).stat() if old is not None else None
            mode = stat.S_IMODE(metadata.st_mode) if metadata else (0o600 if name == helper.CONFIGURATION else 0o644)
            entries.append(
                {
                    "name": name.as_posix(),
                    "old": old,
                    "new": new,
                    "mode": mode,
                    "old_mode": mode,
                    "ownership": (metadata.st_uid, metadata.st_gid) if metadata else None,
                    "mtime_ns": metadata.st_mtime_ns if metadata else None,
                }
            )
        return entries


def skill_entries(root, release, desired, baseline):
    history_name = (RUNTIME / "packaged-skill-revisions.json").as_posix()
    history = {}
    if history_name in desired["files"]:
        data = read(release / history_name)
        if data is None or sha(data) != desired["files"][history_name]["sha256"]:
            raise ValueError("Packaged skill revision metadata changed")
        value = json.loads(data)
        if value.get("version") != 1 or set(value) != {"version", "assets"} or not isinstance(value["assets"], dict):
            raise ValueError("Invalid packaged skill revision metadata")
        for name, versions in value["assets"].items():
            path = Path(name)
            if path.is_absolute() or ".." in path.parts or len(path.parts) < 2 or path.as_posix() != name:
                raise ValueError("Invalid published skill path")
            if not isinstance(versions, list) or len(versions) > 256:
                raise ValueError("Invalid published skill versions")
            for version in versions:
                if (
                    set(version) != {"revision", "sha256"}
                    or not re.fullmatch(r"[0-9a-f]{40}", str(version["revision"]))
                    or not re.fullmatch(r"[0-9a-f]{64}", str(version["sha256"]))
                ):
                    raise ValueError("Invalid published skill digest")
            history[name] = {version["sha256"] for version in versions}
    entries = []
    for name in desired["files"]:
        asset = Path(name)
        if not asset.is_relative_to(SKILLS):
            continue
        relative = asset.relative_to(SKILLS)
        if len(relative.parts) < 2 or not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,63}", relative.parts[0]):
            raise ValueError("Invalid packaged native skill path")
        target_name = PROFILE / "data/skills" / relative
        old, new = read(root / target_name), read(release / asset)
        if new is None or sha(new) != desired["files"][name]["sha256"]:
            raise ValueError("Packaged skill changed during preparation")
        if old == new:
            continue
        expected = read(root / asset) if name in baseline["files"] else None
        if old is not None and old != expected and sha(old) not in history.get(relative.as_posix(), set()):
            raise ValueError("Native skill was customized; preserve its current contents: " + relative.parts[0])
        metadata = (root / target_name).stat() if old is not None else None
        profile = root / PROFILE
        owner = profile.stat() if profile.exists() else (root / "var/lib/ladybird-ui").stat()
        entries.append(
            {
                "name": target_name.as_posix(),
                "old": old,
                "new": new,
                "mode": stat.S_IMODE(metadata.st_mode) if metadata else 0o600,
                "old_mode": stat.S_IMODE(metadata.st_mode) if metadata else 0o600,
                "ownership": (metadata.st_uid, metadata.st_gid) if metadata else (owner.st_uid, owner.st_gid),
                "mtime_ns": metadata.st_mtime_ns if metadata else None,
                "skill_asset": True,
            }
        )
    return entries


def skill_parents(root, entry):
    boundary = root / PROFILE
    pending = []
    directory = (root / entry["name"]).parent
    while not directory.exists():
        if not directory.is_relative_to(boundary):
            raise ValueError("Skill parent escaped the reference profile")
        pending.append(directory)
        directory = directory.parent
    for directory in reversed(pending):
        directory.mkdir(mode=0o700)
        os.chown(directory, *entry["ownership"])


def seed_skills(profile, source):
    """First-start provisioning before SkillStore exists; never replace user files."""
    if any(path.is_symlink() for path in (profile, *profile.parents)):
        raise ValueError("The reference profile cannot be a link")
    profile.mkdir(parents=True, exist_ok=True, mode=0o700)
    for directory in sorted(source.iterdir()):
        if not directory.is_dir() or not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,63}", directory.name):
            continue
        for path in sorted(directory.rglob("*")):
            if path.is_dir():
                continue
            data = read(path)
            if data is None:
                raise ValueError("Packaged skill vanished")
            target = profile / "data/skills" / path.relative_to(source)
            if read(target) is not None:
                continue
            target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            atomic_write(target, data, None, 0o600)


def verify_backups(entries, backup):
    for entry in entries:
        if "runtime_swap" in entry:
            swap = entry["runtime_swap"]
            if swap["previous"].exists() and inventory(swap["previous"]) != swap["before"]:
                raise ValueError("Runtime backup is invalid; refuse restoration")
            continue
        if entry["old"] is not None and read(backup / "code" / entry["name"]) != entry["old"]:
            raise ValueError("Code backup is invalid; refuse restoration")


def restore_code(root, entries, backup):
    verify_backups(entries, backup)
    for entry in reversed(entries):
        if "runtime_swap" in entry:
            swap = entry["runtime_swap"]
            if swap["swapped"]:
                expected = swap["current"] if swap.get("in_place") else swap["after"]
                if inventory(root / RUNTIME) != expected:
                    raise ValueError("Concurrent runtime change; refuse a blind rollback")
                if swap.get("in_place"):
                    sync_runtime(swap["previous"], root / RUNTIME, expected, {})
                else:
                    (root / RUNTIME).rename(swap["work"] / "rejected-runtime")
                    swap["previous"].rename(root / RUNTIME)
                swap["swapped"] = False
            continue
        path = root / entry["name"]
        current = read(path)
        if current == entry["old"]:
            continue
        if current != entry["new"]:
            raise ValueError("Concurrent code change; refuse a blind rollback")
        if entry["old"] is None:
            path.unlink()
        else:
            atomic_write(path, entry["old"], current, entry["old_mode"], entry["ownership"])
            os.utime(path, ns=(entry["mtime_ns"], entry["mtime_ns"]))


@contextlib.contextmanager
def update_lock(root):
    import fcntl

    path = root / "run/ladybird-reference-update.lock"
    safe(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    with os.fdopen(descriptor, "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


def apply_release(root, release, backup, services, *, previous=None, dependencies=None):
    for path in (root, release, backup.parent):
        if any(parent.is_symlink() for parent in (path, *path.parents)):
            raise ValueError("Refuse a link in an update root")
    for name in (*PROTECTED, RUNTIME.as_posix(), "etc/systemd/system", "etc/nginx/snippets"):
        protected = (root / name).absolute()
        if backup.absolute().is_relative_to(protected) or protected.is_relative_to(backup.absolute()):
            raise ValueError("Backup must be outside managed code and protected state")
    with update_lock(root):
        return apply_locked(root, release, backup, services, previous=previous, dependencies=dependencies)


def remove_prepared(path, runtime):
    if not path.is_relative_to(runtime) or path == runtime:
        raise ValueError("Invalid prepared dependency directory")
    if path.is_symlink():
        path.unlink()
    elif path.exists():
        shutil.rmtree(path)


def prepare_dependencies(runtime):
    """Only the new private runtime is changed; no live pip/npm installation."""
    # New code must be readable by service users even when the installer keeps
    # its own staging, backups and state private with umask 077.
    for component in (runtime, runtime / "UnkernelSandboxMCP"):
        if (component / "package-lock.json").exists():
            remove_prepared(component / "node_modules", runtime)
            subprocess.run(
                ["npm", "--prefix", str(component), "ci", "--omit=dev", "--ignore-scripts"],
                check=True,
                capture_output=True,
                timeout=300,
                umask=0o022,
            )
    requirements = runtime / "requirements-viewer.txt"
    if requirements.exists():
        venv = runtime / "viewer-venv"
        remove_prepared(venv, runtime)
        subprocess.run(
            ["python3", "-m", "venv", "--copies", str(venv)],
            check=True,
            capture_output=True,
            timeout=90,
            umask=0o022,
        )
        subprocess.run(
            [str(venv / "bin/python"), "-m", "pip", "install", "--disable-pip-version-check", "-r", str(requirements)],
            check=True,
            capture_output=True,
            timeout=300,
            umask=0o022,
        )


def prepare_runtime(root, release, entries, dependencies, desired):
    parent = root / RUNTIME.parent

    def size(directory):
        total = 0
        for current, _directories, files in os.walk(directory, followlinks=False):
            for name in files:
                item = Path(current) / name
                if not item.is_symlink():
                    total += item.stat().st_size
        return total

    # Allow for dependency preparation, a full OverlayFS previous runtime and
    # the cold state backup before stopping anything. Never delete old backups
    # or a user's build tree to make an update fit.
    needed = 2 * size(root / RUNTIME) + size(release / RUNTIME) + sum(size(root / name) for name in PROTECTED)
    if shutil.disk_usage(parent).free < needed + 128 * 1024**2:
        raise ValueError("Insufficient free space for preparation and cold backups")
    work = Path(tempfile.mkdtemp(prefix=".reference-update-", dir=parent))
    prepared, previous = work / "prepared-runtime", work / "previous-runtime"
    before = inventory(root / RUNTIME)
    shutil.copytree(root / RUNTIME, prepared, symlinks=True)
    copy_ownership(root / RUNTIME, prepared)
    try:
        if "native" in desired:
            remove_prepared(prepared / "native", prepared)
            shutil.copytree(release / NATIVE, prepared / "native", symlinks=True)
            if native_manifest(prepared / "native") != desired["native"]:
                raise ValueError("Prepared native package digest mismatch")
        for entry in entries:
            relative = Path(entry["name"])
            if relative.is_relative_to(RUNTIME):
                atomic_write(
                    prepared / relative.relative_to(RUNTIME),
                    entry["new"],
                    entry["old"],
                    entry["mode"],
                    entry["ownership"],
                )
        (dependencies or prepare_dependencies)(prepared)
        if inventory(root / RUNTIME) != before:
            raise ValueError("Runtime changed during preparation; no services were stopped")
        return {
            "work": work,
            "prepared": prepared,
            "previous": previous,
            "before": before,
            "after": inventory(prepared),
            "swapped": False,
        }
    except BaseException:
        shutil.rmtree(work)
        raise


def runtime_row(path, boundary):
    if not path.is_relative_to(boundary):
        raise ValueError("Runtime path escaped its boundary")
    parent = path.parent
    while parent != boundary:
        if parent.is_symlink():
            raise ValueError("Concurrent link in runtime parent")
        parent = parent.parent
    if not path.exists() and not path.is_symlink():
        return None
    metadata = path.lstat()
    if path.is_symlink():
        return ("link", os.readlink(path))
    if not path.is_file():
        return ("directory",)
    return (file_sha(path), stat.S_IMODE(metadata.st_mode), metadata.st_mtime_ns, metadata.st_uid, metadata.st_gid)


def sync_runtime(source, target, expected, journal):
    """OverlayFS fallback with stopped services; links are never traversed."""
    if source.is_symlink() or target.is_symlink() or inventory(target) != expected:
        raise ValueError("Runtime changed before its guarded copy")
    desired = inventory(source)
    journal.clear()
    journal.update(expected)
    for relative in sorted(expected, key=lambda name: len(Path(name).parts), reverse=True):
        old, new = expected[relative], desired.get(relative)
        if new is None or old[0] == "link" or new[0] == "link":
            path = target / relative
            if runtime_row(path, target) != old:
                raise ValueError("Concurrent runtime change before removal")
            path.unlink()
            journal.pop(relative)
    for relative in desired:
        path = target / relative
        if path.is_dir() and not path.is_symlink():
            # Only empty directories left by the verified old package can be
            # replaced. Unknown files/links make rmdir fail, never recurse-delete.
            for parent, directories, _files in os.walk(path, topdown=False, followlinks=False):
                for name in directories:
                    (Path(parent) / name).rmdir()
            path.rmdir()

    def copy_file(src, dst):
        path = Path(dst)
        relative = path.relative_to(target).as_posix()
        if runtime_row(path, target) != journal.get(relative):
            raise ValueError("Concurrent runtime change during copy")
        data = Path(src).read_bytes()
        metadata = Path(src).stat()
        old = read(path)
        atomic_write(path, data, old, stat.S_IMODE(metadata.st_mode), (metadata.st_uid, metadata.st_gid))
        journal[relative] = runtime_row(path, target)
        try:
            shutil.copystat(src, dst)
        finally:
            row = runtime_row(path, target)
            if row is None or row[0] != sha(data):
                raise ValueError("Concurrent runtime content change")
            journal[relative] = row
        return dst

    try:
        shutil.copytree(source, target, symlinks=True, dirs_exist_ok=True, copy_function=copy_file)
    finally:
        # copytree creates links itself. Record only exact expected link targets;
        # any unrelated concurrent file remains outside this ownership journal.
        for relative, row in desired.items():
            if row[0] == "link" and runtime_row(target / relative, target) == row:
                journal[relative] = row
    copy_ownership(source, target)
    if inventory(target) != desired:
        raise ValueError("Runtime copy did not match the prepared package")


def activate_runtime(root, swap):
    try:
        (root / RUNTIME).rename(swap["previous"])
    except OSError as error:
        if error.errno != errno.EXDEV:
            raise
        # Kernel OverlayFS cannot rename lower/merged directories. Retain a
        # complete verified previous tree, then replace files while all its
        # consumers are stopped; never follow external dependency symlinks.
        shutil.copytree(root / RUNTIME, swap["previous"], symlinks=True)
        copy_ownership(root / RUNTIME, swap["previous"])
        if inventory(swap["previous"]) != swap["before"]:
            raise ValueError("Overlay runtime backup is invalid") from error
        swap["in_place"] = True
        swap["swapped"] = True
        swap["current"] = {}
        sync_runtime(swap["prepared"], root / RUNTIME, swap["before"], swap["current"])
        return
    try:
        swap["prepared"].rename(root / RUNTIME)
        swap["swapped"] = True
    except BaseException:
        swap["previous"].rename(root / RUNTIME)
        raise


def apply_locked(root, release, backup, services, *, previous=None, dependencies=None):
    entries, desired, baseline, retained_configuration = prepare_entries(root, release, previous)
    identities = identity_entries(root, release, desired)
    for entry in identities:
        if any(item["name"] == entry["name"] for item in entries):
            raise ValueError("Release configuration conflicts with shared identity migration")
    entries.extend(identities)
    skills = skill_entries(root, release, desired, baseline)
    entries.extend(skills)
    runtime_restart = False
    if not entries:
        if not hasattr(services, "prepare_validation"):
            return {"already_current": True, "userdata_restored": False}
        services.prepare_validation(root, desired, manifest_bytes=(release / MANIFEST).read_bytes())
        try:
            services.check()
        except (RuntimeError, OSError, subprocess.CalledProcessError):
            # A previous interrupted activation can leave current files with an
            # old process. Repair through the same cold-backup transaction.
            runtime_restart = True
        else:
            return {"already_current": True, "userdata_restored": False, "runtime_checked": True}
    if backup.exists():
        raise ValueError("A new private backup directory is required")
    swap = prepare_runtime(root, release, entries, dependencies, desired)
    entries.append({"runtime_swap": swap})
    backup.mkdir(parents=True, mode=0o700)
    for entry in entries:
        if "runtime_swap" in entry:
            continue
        if entry["old"] is not None:
            path = backup / "code" / entry["name"]
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(entry["old"])
            path.chmod(0o600)
    verify_backups(entries, backup)
    if hasattr(services, "prepare_validation"):
        services.prepare_validation(root, desired, manifest_bytes=(release / MANIFEST).read_bytes())
    active = services.snapshot()
    entered, applied = False, False
    try:
        entered = True
        services.stop()
        exclusions = {entry["name"] for entry in identities if entry["name"] == "etc/ladybird-private-ui/instance.env"}
        exclusions.update(entry["name"] for entry in skills)
        before = protected_state(root, exclusions)
        omitted_runtime = backup_protected(root, backup)
        if inventory(root / RUNTIME) != swap["before"]:
            raise ValueError("Runtime changed before activation")
        activate_runtime(root, swap)
        for entry in entries:
            if "runtime_swap" in entry or Path(entry["name"]).is_relative_to(RUNTIME):
                continue
            if entry.get("skill_asset"):
                skill_parents(root, entry)
            atomic_write(root / entry["name"], entry["new"], entry["old"], entry["mode"], entry["ownership"])
        applied = True
        if protected_state(root, exclusions) != before:
            raise ValueError("Protected state changed; never restore old sessions or permissions")
        if any(file_sha(root / name) != digest for name, digest in retained_configuration.items()):
            raise ValueError("Preserved deployment configuration changed during activation")
        if hasattr(services, "validate"):
            services.validate()
        services.start(active)
        services.check()
        receipt = {
            "revision": desired["revision"],
            "files_updated": len(entries) - 1,
            "userdata_restored": False,
            "previous_runtime": str(swap["previous"]),
            "protected_state_unchanged": True,
            "transient_runtime_entries_not_backed_up": omitted_runtime,
            "identity_migrated": bool(identities),
            "packaged_skill_files_updated": len(skills),
            "native_sha256": desired.get("native", {}).get("sha256"),
            "already_current": False,
            "runtime_restart_repaired": runtime_restart,
            "runtime_copy_fallback": bool(swap.get("in_place")),
            "preserved_deployment_settings": retained_configuration,
        }
        save_json(backup / "receipt.json", receipt)
        return receipt
    except BaseException:
        restored = False
        try:
            if entered:
                services.stop()
            restore_code(root, entries, backup)
            if hasattr(services, "validate"):
                services.validate()
            restored = True
        finally:
            save_json(
                backup / "rollback.json",
                {
                    "code_restored": restored,
                    "restart_allowed": restored,
                    "userdata_restored": False,
                    "activation_completed": applied,
                },
            )
            if restored and entered:
                if hasattr(services, "prepare_validation"):
                    services.prepare_validation(root, baseline, rollback=True)
                services.start(active)
                services.check()
        raise


class SystemdServices:
    def prepare_validation(self, root, manifest, *, rollback=False, manifest_bytes=None):
        self.root = root
        self.expected_native = manifest.get("native")
        if rollback:
            self.expected_release = file_sha(root / MANIFEST) if (root / MANIFEST).exists() else None
        else:
            if manifest_bytes is None:
                raise ValueError("The prepared manifest bytes are required")
            self.expected_release = sha(manifest_bytes)

    @staticmethod
    def run(*args):
        return subprocess.run(args, check=True, capture_output=True, text=True, timeout=120)

    def snapshot(self):
        active = set()
        for name in SERVICES:
            reply = subprocess.run(
                ["systemctl", "show", name, "-p", "LoadState", "-p", "ActiveState"],
                capture_output=True,
                text=True,
                check=False,
                timeout=15,
            )
            if "LoadState=not-found" in reply.stdout:
                continue
            if reply.returncode:
                raise RuntimeError("Cannot inspect service state")
            if any("ActiveState=" + state in reply.stdout.splitlines() for state in ("active", "activating")):
                active.add(name)
        return active

    def stop(self):
        active = self.snapshot()
        if active:
            # Disable socket activation before stopping its consumers.
            sockets = [name for name in SERVICES if name in active and name.endswith(".socket")]
            if sockets:
                self.run("systemctl", "stop", *sockets)
            consumers = [name for name in SERVICES if name in active and name not in sockets]
            if consumers:
                self.run("systemctl", "stop", *consumers)
        if self.snapshot():
            raise RuntimeError("A component did not stop; no cold backup is safe")

    def start(self, active):
        self.run("systemctl", "daemon-reload")
        for name in START_ORDER:
            if name in active:
                self.run("systemctl", "start", name)

    def check(self):
        active = self.snapshot()
        if self.expected_native and "ladybird-private-browser.service" in active:
            self.verify_native_processes()
        if "codex-webhook.service" not in active:
            return
        deadline = time.monotonic() + 15
        while True:
            try:
                with urllib.request.urlopen("http://127.0.0.1:8791/healthz", timeout=2) as response:
                    value = json.load(response)
                    if (
                        response.status == 200
                        and value.get("ok") is True
                        and (self.expected_release is None or value.get("release") == self.expected_release)
                    ):
                        return
            except (OSError, ValueError):
                pass
            if time.monotonic() >= deadline:
                raise RuntimeError("Updated connector readiness failed")
            time.sleep(0.2)  # Bounded deployment readiness, never browser event acquisition.

    def validate(self):
        self.run("nginx", "-t")
        self.run("systemctl", "reload", "nginx")

    def verify_native_processes(self):
        """Read only executable identity, never command arguments or credentials."""
        reply = self.run("systemctl", "show", "ladybird-private-browser.service", "-p", "MainPID", "--value")
        main = int(reply.stdout.strip())
        if main <= 0:
            raise RuntimeError("Updated native browser did not start")
        expected = {
            "Ladybird": self.expected_native["entries"]["usr/bin/Ladybird"]["sha256"],
            "Hub": self.expected_native["entries"]["usr/libexec/Hub"]["sha256"],
        }
        metadata = (Path("/proc") / str(main)).stat()
        # Rootless systemd may not have CAP_SYS_PTRACE. Use the original service
        # UID's normal /proc access, without widening capabilities or reading
        # arguments, environments, browser memory or credentials.
        subprocess.run(
            [
                "/usr/bin/python3",
                "-I",
                "-B",
                str(self.root / RUNTIME / "reference_update.py"),
                "attest-native",
                "--pid",
                str(main),
            ],
            input=json.dumps(expected),
            text=True,
            check=True,
            capture_output=True,
            timeout=15,
            user=metadata.st_uid,
            group=metadata.st_gid,
            extra_groups=[],
            cwd="/",
            env={"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"},
        )


def attest_native(main, expected):
    if set(expected) != {"Ladybird", "Hub"} or not all(
        re.fullmatch(r"[0-9a-f]{64}", value) for value in expected.values()
    ):
        raise ValueError("Invalid executable identities")
    if main <= 0 or (Path("/proc") / str(main)).stat().st_uid != os.geteuid():
        raise ValueError("The native process must belong to this service UID")
    processes = {}
    for path in Path("/proc").iterdir():
        if not path.name.isdigit():
            continue
        try:
            data = (path / "stat").read_text()
            fields = data[data.rfind(")") + 2 :].split()
            processes[int(path.name)] = (int(fields[1]), fields[19])
        except (FileNotFoundError, ProcessLookupError, PermissionError):
            continue
    owned = {main}
    while True:
        following = owned | {pid for pid, (parent, _started) in processes.items() if parent in owned}
        if following == owned:
            break
        owned = following
    found = set()
    for pid in owned:
        executable = Path("/proc") / str(pid) / "exe"
        try:
            name = Path(os.readlink(executable).removesuffix(" (deleted)")).name
            if name not in ("Ladybird", "Hub"):
                continue
            if file_sha(executable) != expected[name]:
                raise RuntimeError("Running native executable differs from the prepared release")
            fields = (executable.parent / "stat").read_text()
            started = fields[fields.rfind(")") + 2 :].split()[19]
            if started != processes[pid][1]:
                raise RuntimeError("Native process changed during verification")
            found.add(name)
        except (FileNotFoundError, ProcessLookupError):
            continue
    if found != {"Ladybird", "Hub"}:
        raise RuntimeError("Cannot attest both native browser executables")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    manifest = commands.add_parser("manifest")
    manifest.add_argument("--root", type=Path, required=True)
    manifest.add_argument("--revision", required=True)
    manifest.add_argument("--native-package", type=Path)
    bundle = commands.add_parser("bundle")
    bundle.add_argument("--root", type=Path, required=True)
    bundle.add_argument("--output", type=Path, required=True)
    unpack = commands.add_parser("unpack")
    unpack.add_argument("--archive", type=Path, required=True)
    unpack.add_argument("--sha256", required=True)
    unpack.add_argument("--destination", type=Path, required=True)
    apply = commands.add_parser("apply")
    apply.add_argument("--release", type=Path, required=True)
    apply.add_argument("--previous-release", type=Path)
    apply.add_argument("--backup", type=Path, required=True)
    attest = commands.add_parser("attest-native")
    attest.add_argument("--pid", type=int, required=True)
    seed = commands.add_parser("seed-skills")
    seed.add_argument("--profile", type=Path, required=True)
    seed.add_argument("--source", type=Path, required=True)
    args = parser.parse_args()
    if args.command == "bundle":
        print(json.dumps(bundle_release(args.root, args.output)))
        return
    if args.command == "unpack":
        unpack_release(args.archive, args.sha256, args.destination)
        return
    if args.command == "manifest":
        if args.native_package:
            install_native_payload(args.root, args.native_package)
        write_manifest(args.root, args.revision)
        return
    if args.command == "attest-native":
        attest_native(args.pid, json.load(sys.stdin))
        print(json.dumps({"verified": True}))
        return
    if args.command == "seed-skills":
        seed_skills(args.profile, args.source)
        return
    if os.geteuid() != 0:
        parser.error("Run the reference update as root")
    manifest = release_manifest(args.release)
    if "native" not in manifest:
        parser.error(
            "The update requires a complete reviewed native package; use --native-package or its release archive"
        )
    required = ("reference_update.py", "instance_config.py", "server.ts", "start-browser", "whatsapp-read-mcp.py")
    if any((RUNTIME / name).as_posix() not in manifest["files"] for name in required):
        parser.error("The release is incomplete")
    if manifest["files"][(RUNTIME / "reference_update.py").as_posix()]["sha256"] != file_sha(Path(__file__)):
        parser.error("Run the installer/updater from the same reviewed release")
    result = apply_release(Path("/"), args.release, args.backup, SystemdServices(), previous=args.previous_release)
    print(json.dumps(result))


if __name__ == "__main__":
    main()
