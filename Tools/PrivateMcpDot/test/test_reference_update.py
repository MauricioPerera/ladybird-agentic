"""Updater contracts: synthetic filesystem and service backend; no host services."""

import errno
import importlib.machinery
import importlib.util
import io
import json
import os
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tarfile
import tempfile
import unittest

from pathlib import Path
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location(
    "reference_update", Path(__file__).resolve().parents[1] / "reference_update.py"
)
assert SPEC is not None and isinstance(SPEC.loader, importlib.machinery.SourceFileLoader)
update = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(update)


class Services:
    def __init__(self):
        self.active = {"ladybird-private-browser.service", "codex-webhook.service", "ladybird-whatsapp-tools.socket"}
        self.original = self.active.copy()
        self.events = []
        self.fail_health = False

    def snapshot(self):
        return self.active.copy()

    def stop(self):
        self.events.append("stop")
        self.active.clear()

    def start(self, active):
        self.events.append("start")
        self.active = active.copy()

    def check(self):
        self.events.append("check")
        if self.fail_health:
            self.fail_health = False
            raise RuntimeError("Synthetic readiness failure")


class ReferenceUpdateTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.live, self.release, self.backup = (self.root / name for name in ("live", "release", "backup"))
        self.services = Services()
        for root, version in ((self.live, "old"), (self.release, "new")):
            self.write(root, update.RUNTIME / "server.ts", version)
            self.write(root, "etc/systemd/system/codex-webhook.service", "unit " + version)
            self.write(
                root,
                "etc/ladybird-private-ui/instance.env",
                "LADYBIRD_PUBLIC_ORIGIN=https://fixture.example\nLADYBIRD_DOT_OWNER=fixture\n",
            )
            update.write_manifest(root, version)
        self.protected = {
            "var/lib/ladybird-ui/profile/data/session.db": b"synthetic linked session",
            "var/lib/ladybird-permissions/permissions.json": b'{"revision":19,"administration":false}',
            "var/lib/ladybird-auth/identity.sqlite": b"synthetic enrolled identity",
            "var/lib/codex-webhook/events.sqlite": b"synthetic OAuth and subscriptions",
            "etc/ladybird-private-ui/attachment-link-key": b"synthetic existing secret",
        }
        for relative, data in self.protected.items():
            self.write(self.live, relative, data, 0o600)
        self.write(self.live, update.RUNTIME / "local-adapter.py", "preserved local extension")

    @staticmethod
    def write(root, name, value, mode=0o644):
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(value.encode() if isinstance(value, str) else value)
        path.chmod(mode)
        return path

    def state(self):
        return {
            name: (path.read_bytes(), stat.S_IMODE(path.stat().st_mode), path.stat().st_mtime_ns)
            for name in self.protected
            for path in (self.live / name,)
        }

    def apply(self, **kwargs):
        return update.apply_release(self.live, self.release, self.backup, self.services, **kwargs)

    def test_update_preserves_state_local_extensions_and_prior_service_states(self):
        before = self.state()
        receipt = self.apply()
        self.assertEqual((self.live / update.RUNTIME / "server.ts").read_text(), "new")
        self.assertEqual((self.live / update.RUNTIME / "local-adapter.py").read_text(), "preserved local extension")
        self.assertEqual(self.state(), before)
        self.assertEqual(self.services.active, self.services.original)
        self.assertFalse(receipt["userdata_restored"])
        self.assertTrue(receipt["protected_state_unchanged"])

    def test_repeated_release_is_idempotent_without_service_disruption(self):
        self.apply()
        self.services.events.clear()
        result = update.apply_release(self.live, self.release, self.root / "second-backup", self.services)
        self.assertTrue(result["already_current"])
        self.assertEqual(self.services.events, [])

    def profile_socket(self, name="Ladybird.socket", *, listening=False):
        path = self.live / update.PROFILE / "runtime" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        stream = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.addCleanup(stream.close)
        stream.bind(str(path))
        if listening:
            stream.listen(1)
        else:
            stream.close()
        return path, stream

    def test_stale_native_ipc_socket_is_preserved_without_backing_it_up(self):
        path, _ = self.profile_socket()
        identity = path.lstat()
        lock = self.write(self.live, update.PROFILE / "runtime/startup.lock", "native lock", 0o600)
        before = self.state()
        receipt = self.apply()
        self.assertTrue(receipt["protected_state_unchanged"])
        self.assertEqual(
            receipt["transient_runtime_entries_not_backed_up"], [str(update.PROFILE / "runtime/Ladybird.socket")]
        )
        self.assertEqual(path.lstat(), identity, "The updater must not unlink or chmod the native socket")
        self.assertEqual(self.state(), before)
        self.assertFalse((self.backup / "userdata" / path.relative_to(self.live)).exists())
        self.assertEqual((self.backup / "userdata" / lock.relative_to(self.live)).read_bytes(), b"native lock")
        self.assertEqual(self.services.active, self.services.original)

    def test_active_native_ipc_socket_rejects_update_and_recovers_services(self):
        path, stream = self.profile_socket(listening=True)
        before, identity = self.state(), path.lstat()
        with self.assertRaisesRegex(ValueError, "Active profile IPC socket"):
            self.apply()
        self.assertEqual(stream.getsockname(), str(path))
        self.assertEqual(path.lstat(), identity)
        self.assertEqual(self.state(), before)
        self.assertEqual((self.live / update.RUNTIME / "server.ts").read_text(), "old")
        self.assertEqual(self.services.active, self.services.original)

    def test_bound_native_socket_is_not_mistaken_for_a_stale_node(self):
        path = self.live / update.PROFILE / "runtime/Ladybird.socket"
        path.parent.mkdir(parents=True)
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as stream:
            stream.bind(str(path))
            with self.assertRaisesRegex(ValueError, "Active profile IPC socket"):
                self.apply()
            self.assertEqual(stream.getsockname(), str(path))
        self.assertEqual(self.services.active, self.services.original)

    def test_native_socket_owner_must_match_its_profile(self):
        path, _ = self.profile_socket()
        profile = self.live / update.PROFILE
        original_stat = Path.stat

        def different_owner(item, *args, **kwargs):
            result = original_stat(item, *args, **kwargs)
            if item == profile:
                fields = list(result)
                fields[4] += 1
                return os.stat_result(fields)
            return result

        with patch.object(Path, "stat", different_owner):
            with self.assertRaisesRegex(ValueError, "Unexpected profile IPC socket owner"):
                self.apply()
        self.assertTrue(stat.S_ISSOCK(path.lstat().st_mode))
        self.assertEqual(self.services.active, self.services.original)

    def test_native_socket_replaced_by_data_during_validation_is_not_discarded(self):
        path, _ = self.profile_socket()
        original_read = Path.read_bytes

        def replaced(item):
            result = original_read(item)
            if item == Path("/proc/net/unix") and path.is_socket():
                path.unlink()
                path.write_bytes(b"concurrent persistent data")
            return result

        with patch.object(Path, "read_bytes", replaced):
            with self.assertRaisesRegex(ValueError, "Profile IPC socket changed"):
                self.apply()
        self.assertEqual(path.read_bytes(), b"concurrent persistent data")
        self.assertEqual(self.services.active, self.services.original)

    def test_regular_data_named_like_native_ipc_socket_is_backed_up(self):
        path = self.write(self.live, update.PROFILE / "runtime/Ladybird.socket", "persistent data", 0o600)
        self.apply()
        self.assertEqual(path.read_bytes(), b"persistent data")
        self.assertEqual((self.backup / "userdata" / path.relative_to(self.live)).read_bytes(), b"persistent data")

    def test_an_unrecognized_profile_socket_still_rejects_update(self):
        path, _ = self.profile_socket("unrecognized.socket")
        with self.assertRaisesRegex(ValueError, "Unsupported entry"):
            self.apply()
        self.assertTrue(stat.S_ISSOCK(path.lstat().st_mode))
        self.assertEqual(self.services.active, self.services.original)

    def test_hard_linked_native_socket_is_not_omitted(self):
        path, _ = self.profile_socket()
        other = self.root / "other.socket"
        other.hardlink_to(path)
        with self.assertRaisesRegex(ValueError, "Linked profile IPC socket"):
            self.apply()
        self.assertEqual(path.lstat().st_ino, other.lstat().st_ino)
        self.assertEqual(path.lstat().st_nlink, 2)
        self.assertEqual(self.services.active, self.services.original)

    def test_native_socket_validation_fails_closed_without_kernel_metadata(self):
        path, _ = self.profile_socket()
        read_bytes = Path.read_bytes

        def unavailable(item):
            if item == Path("/proc/net/unix"):
                raise PermissionError("Synthetic inaccessible kernel metadata")
            return read_bytes(item)

        with patch.object(Path, "read_bytes", unavailable):
            with self.assertRaisesRegex(ValueError, "Profile IPC state unavailable"):
                self.apply()
        self.assertTrue(stat.S_ISSOCK(path.lstat().st_mode))
        self.assertEqual(self.services.active, self.services.original)

    def test_health_failure_with_stale_socket_rolls_back_only_code(self):
        path, _ = self.profile_socket()
        before, identity = self.state(), path.lstat()
        self.services.fail_health = True
        versions = []
        original_check = self.services.check

        def check():
            versions.append((self.live / update.RUNTIME / "server.ts").read_text())
            original_check()

        with patch.object(self.services, "check", check):
            with self.assertRaisesRegex(RuntimeError, "Synthetic readiness failure"):
                self.apply()
        self.assertEqual(versions, ["new", "old"], "The injected failure must occur after activation, then recover")
        self.assertEqual(path.lstat(), identity)
        self.assertEqual(self.state(), before)
        self.assertEqual(self.services.active, self.services.original)
        self.assertFalse(json.loads((self.backup / "rollback.json").read_text())["userdata_restored"])

    def test_customized_managed_file_fails_before_stopping_any_service(self):
        self.write(self.live, update.RUNTIME / "server.ts", "customized")
        with self.assertRaisesRegex(ValueError, "modified"):
            self.apply()
        self.assertEqual(self.services.events, [])
        self.assertEqual((self.live / update.RUNTIME / "server.ts").read_text(), "customized")

    def test_local_deployment_setting_is_preserved_if_upstream_did_not_change_it(self):
        name = "etc/nginx/snippets/ladybird-mcp-transport.nginx.conf"
        for root in (self.live, self.release):
            self.write(root, name, "proxy_set_header X-Forwarded-Proto $scheme;\n")
            update.write_manifest(root, root.name)
        local = self.write(self.live, name, "proxy_set_header X-Forwarded-Proto https;\n")
        before = (local.read_bytes(), local.stat().st_mtime_ns)
        self.apply()
        self.assertEqual((local.read_bytes(), local.stat().st_mtime_ns), before)
        self.services.events.clear()
        update.apply_release(self.live, self.release, self.root / "repeat-with-local-config", self.services)
        self.assertEqual(self.services.events, [])
        self.assertEqual((local.read_bytes(), local.stat().st_mtime_ns), before)

    def test_changed_upstream_and_local_deployment_setting_conflict_before_stopping(self):
        name = "etc/nginx/snippets/ladybird-mcp-transport.nginx.conf"
        for root, text in ((self.live, "upstream old"), (self.release, "upstream new")):
            self.write(root, name, text)
            update.write_manifest(root, root.name)
        local = self.write(self.live, name, "operator setting")
        with self.assertRaisesRegex(ValueError, "modified"):
            self.apply()
        self.assertEqual(self.services.events, [])
        self.assertEqual(local.read_text(), "operator setting")

    def test_tampered_release_fails_before_stopping_any_service(self):
        self.write(self.release, update.RUNTIME / "server.ts", "corrupted")
        with self.assertRaisesRegex(ValueError, "digest"):
            self.apply()
        self.assertEqual(self.services.events, [])

    def test_release_cannot_own_configuration_permissions_or_sessions(self):
        manifest = self.release / update.MANIFEST
        value = json.loads(manifest.read_text())
        value["files"]["var/lib/ladybird-permissions/permissions.json"] = {"sha256": "0" * 64, "mode": 0o600}
        manifest.write_text(json.dumps(value))
        with self.assertRaisesRegex(ValueError, "managed path"):
            self.apply()
        self.assertEqual(self.services.events, [])

    def test_symlinked_code_target_cannot_redirect_an_update(self):
        outside = self.write(self.root, "outside.ts", "outside")
        path = self.live / update.RUNTIME / "server.ts"
        path.unlink()
        path.symlink_to(outside)
        with self.assertRaisesRegex(ValueError, "link"):
            self.apply()
        self.assertEqual(outside.read_text(), "outside")
        self.assertEqual(self.services.events, [])

    def test_readiness_failure_restores_only_code_and_original_services(self):
        before = self.state()
        self.services.fail_health = True
        with self.assertRaisesRegex(RuntimeError, "readiness"):
            self.apply()
        self.assertEqual((self.live / update.RUNTIME / "server.ts").read_text(), "old")
        self.assertEqual((self.live / "etc/systemd/system/codex-webhook.service").read_text(), "unit old")
        self.assertEqual(self.state(), before)
        self.assertEqual(self.services.active, self.services.original)
        self.assertFalse(json.loads((self.backup / "rollback.json").read_text())["userdata_restored"])

    def test_backup_failure_before_activation_recovers_prior_services(self):
        before = self.state()
        with patch.object(update, "backup_protected", side_effect=OSError("Synthetic backup failure")):
            with self.assertRaisesRegex(OSError, "backup"):
                self.apply()
        self.assertEqual((self.live / update.RUNTIME / "server.ts").read_text(), "old")
        self.assertEqual(self.state(), before)
        self.assertEqual(self.services.active, self.services.original)

    def test_failed_code_restore_is_honest_and_does_not_start_a_mixed_release(self):
        self.services.fail_health = True
        with patch.object(update, "restore_code", side_effect=OSError("Synthetic restore failure")):
            with self.assertRaisesRegex(OSError, "restore"):
                self.apply()
        self.assertEqual(self.services.active, set())
        result = json.loads((self.backup / "rollback.json").read_text())
        self.assertFalse(result["restart_allowed"])
        self.assertFalse(result["code_restored"])
        self.assertFalse(result["userdata_restored"])

    def test_legacy_reference_requires_an_explicit_matching_previous_release(self):
        previous = self.root / "previous"
        self.write(previous, update.RUNTIME / "server.ts", "old")
        self.write(previous, "etc/systemd/system/codex-webhook.service", "unit old")
        update.write_manifest(previous, "old")
        (self.live / update.MANIFEST).unlink()
        with self.assertRaisesRegex(ValueError, "previous release"):
            self.apply()
        self.assertEqual(self.services.events, [])
        self.apply(previous=previous)
        self.assertEqual((self.live / update.RUNTIME / "server.ts").read_text(), "new")

    def test_configuration_is_not_imported_from_the_release(self):
        self.write(self.release, "etc/ladybird-private-ui/instance.env", "foreign instance")
        before = (self.live / "etc/ladybird-private-ui/instance.env").read_bytes()
        self.apply()
        self.assertEqual((self.live / "etc/ladybird-private-ui/instance.env").read_bytes(), before)

    def test_atomic_failure_removes_only_its_temporary_and_preserves_original(self):
        path = self.write(self.root, "atomic-file", "old", 0o600)
        with patch.object(os, "replace", side_effect=OSError("Synthetic replace failure")):
            with self.assertRaises(OSError):
                update.atomic_write(path, b"new", b"old", 0o600)
        self.assertEqual(path.read_bytes(), b"old")
        self.assertEqual(list(path.parent.glob(".reference-update-*")), [])

    def test_an_update_cannot_place_its_backup_inside_a_profile(self):
        with self.assertRaisesRegex(ValueError, "outside"):
            update.apply_release(
                self.live, self.release, self.live / "var/lib/ladybird-ui/profile/backup", self.services
            )
        self.assertEqual(self.services.events, [])

    def test_cold_backup_preserves_service_account_ownership(self):
        path = self.live / "var/lib/ladybird-ui/profile/data/session.db"
        owner = (1234, 1235) if os.geteuid() == 0 else (os.getuid(), os.getgid())
        os.chown(path, *owner)
        self.apply()
        copied = self.backup / "userdata" / path.relative_to(self.live)
        self.assertEqual((copied.stat().st_uid, copied.stat().st_gid), owner)

    def test_changed_dependency_locks_are_prepared_before_stopping_services(self):
        lock = update.RUNTIME / "package-lock.json"
        self.write(self.live, lock, "old dependency lock")
        self.write(self.release, lock, "new dependency lock")
        update.write_manifest(self.live, "old")
        update.write_manifest(self.release, "new")
        self.services.events.clear()

        def dependencies(prepared):
            self.assertEqual(self.services.events, [])
            self.assertNotEqual(prepared, self.live / update.RUNTIME)
            self.write(prepared, "node_modules/synthetic.txt", "new dependencies")

        self.apply(dependencies=dependencies)
        self.assertEqual((self.live / update.RUNTIME / "node_modules/synthetic.txt").read_text(), "new dependencies")

    def test_dependency_preparation_failure_keeps_code_and_services_running(self):
        with patch.object(update, "prepare_dependencies", side_effect=OSError("Synthetic dependency failure")):
            with self.assertRaisesRegex(OSError, "dependency"):
                self.apply()
        self.assertEqual(self.services.events, [])
        self.assertEqual((self.live / update.RUNTIME / "server.ts").read_text(), "old")

    def test_generated_dependencies_remain_service_readable_with_private_installer_umask(self):
        runtime = self.root / "new-runtime"
        runtime.mkdir()
        (runtime / "requirements-viewer.txt").write_text("synthetic dependency fixture\n")
        (runtime / "package-lock.json").write_text("{}\n")
        real_run = subprocess.run

        def install(command, **kwargs):
            if command[0] == "npm":
                script = (
                    "from pathlib import Path; "
                    f"module=Path({str(runtime / 'node_modules/fixture')!r}); "
                    "module.mkdir(parents=True); "
                    "(module/'index.js').write_text('export default true;\\n')"
                )
                return real_run([sys.executable, "-I", "-B", "-c", script], **kwargs)
            if command[:4] == ["python3", "-m", "venv", "--copies"]:
                return real_run([sys.executable, "-m", "venv", "--copies", "--without-pip", command[-1]], **kwargs)
            self.assertEqual(command[1:4], ["-m", "pip", "install"])
            return real_run([command[0], "-I", "-B", "--version"], **kwargs)

        previous = os.umask(0o077)
        try:
            with patch.object(update.subprocess, "run", side_effect=install):
                update.prepare_dependencies(runtime)
            self.assertEqual(os.umask(0o077), 0o077)
        finally:
            os.umask(previous)
        for directory in (
            runtime / "node_modules",
            runtime / "node_modules/fixture",
            runtime / "viewer-venv",
            runtime / "viewer-venv/bin",
        ):
            with self.subTest(directory=directory.name):
                self.assertEqual(stat.S_IMODE(directory.stat().st_mode) & 0o005, 0o005)
        self.assertTrue((runtime / "node_modules/fixture/index.js").stat().st_mode & stat.S_IROTH)
        self.assertTrue((runtime / "viewer-venv/bin/python").stat().st_mode & stat.S_IXOTH)

    def test_dependency_failure_restores_private_installer_umask(self):
        runtime = self.root / "new-runtime"
        runtime.mkdir()
        (runtime / "package-lock.json").write_text("{}\n")
        previous = os.umask(0o077)
        try:
            with patch.object(update.subprocess, "run", side_effect=OSError("Synthetic dependency failure")):
                with self.assertRaisesRegex(OSError, "Synthetic dependency failure"):
                    update.prepare_dependencies(runtime)
            self.assertEqual(os.umask(0o077), 0o077)
        finally:
            os.umask(previous)

    def test_insufficient_disk_space_fails_before_preparation_or_service_stops(self):
        with patch.object(update.shutil, "disk_usage", return_value=type("Usage", (), {"free": 0})()):
            with self.assertRaisesRegex(ValueError, "Insufficient free space"):
                self.apply()
        self.assertEqual(self.services.events, [])
        self.assertEqual(list((self.live / update.RUNTIME.parent).glob(".reference-update-*")), [])

    def test_user_cannot_run_two_updates_for_the_same_instance(self):
        with update.update_lock(self.live):
            with self.assertRaises(BlockingIOError):
                self.apply()
        self.assertEqual(self.services.events, [])

    def native(self, name):
        root = self.root / name
        for binary in ("AppRun", "usr/bin/Ladybird", "usr/libexec/Hub"):
            self.write(root, binary, "#!/bin/sh\nexit 0\n", 0o755)
        self.write(root, "usr/lib/library.so.1", "synthetic shared library")
        (root / "usr/lib/library.so").symlink_to("library.so.1")
        return root

    def test_native_browser_and_code_activate_together_without_moving_profiles(self):
        native = self.native("native-package")
        update.install_native_payload(self.release, native)
        update.write_manifest(self.release, "new")
        before = self.state()
        self.apply()
        self.assertEqual(update.native_manifest(self.live / update.NATIVE), update.native_manifest(native))
        self.assertEqual(self.state(), before)
        self.assertEqual(
            (self.live / update.RUNTIME / "native-runtime.env").read_text(),
            "LADYBIRD_EXECUTABLE=/usr/local/libexec/ladybird-private-ui/native/AppRun\n",
        )

    def test_native_staging_canonicalizes_only_its_private_copy_under_a_restrictive_umask(self):
        native = self.native("private-native")
        library = native / "usr/lib/library.so.1"
        library.chmod(0o600)
        for directory in (native, native / "usr", native / "usr/bin", native / "usr/libexec", native / "usr/lib"):
            directory.chmod(0o700)
        original = update.inventory(native)
        previous = os.umask(0o077)
        try:
            update.install_native_payload(self.release, native)
        finally:
            os.umask(previous)
        targets = (
            (self.release / update.NATIVE / "usr", 0o755),
            (self.release / update.NATIVE / "usr/lib/library.so.1", 0o644),
            (self.release / update.RUNTIME / "native-runtime.env", 0o644),
        )
        for target, mode in targets:
            with self.subTest(target=target.name):
                self.assertEqual(stat.S_IMODE(target.stat().st_mode), mode)
        self.assertEqual(update.inventory(native), original)

    def test_native_staging_cannot_copy_its_source_into_itself(self):
        native = self.native("overlapping-native")
        with patch.object(update.shutil, "copytree", side_effect=AssertionError("Refuse before copying")):
            with self.assertRaisesRegex(ValueError, "overlap"):
                update.install_native_payload(native / "stage", native)
        self.assertFalse((native / "stage").exists())

    def test_archive_extraction_keeps_a_private_root_and_traversable_code_directories(self):
        update.install_native_payload(self.release, self.native("archive-mode-native"))
        update.write_manifest(self.release, "new")
        archive = self.root / "private-mode.tar.gz"
        result = update.bundle_release(self.release, archive)
        destination = self.root / "private-mode-unpacked"
        previous = os.umask(0o077)
        try:
            update.unpack_release(archive, result["sha256"], destination)
        finally:
            os.umask(previous)
        self.assertEqual(stat.S_IMODE(destination.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE((destination / update.NATIVE / "usr/lib").stat().st_mode), 0o755)

    def test_a_native_package_link_cannot_read_or_execute_outside_the_release(self):
        native = self.native("escaping-native")
        (native / "foreign").symlink_to(self.root / "live", target_is_directory=True)
        with self.assertRaisesRegex(ValueError, "escapes"):
            update.install_native_payload(self.release, native)
        self.assertEqual(self.services.events, [])

    def test_tampered_native_binary_fails_before_stopping_services(self):
        native = self.native("tampered-native")
        update.install_native_payload(self.release, native)
        update.write_manifest(self.release, "new")
        self.write(self.release, update.NATIVE / "usr/bin/Ladybird", "corrupted binary", 0o755)
        with self.assertRaisesRegex(ValueError, "digest"):
            self.apply()
        self.assertEqual(self.services.events, [])

    def full_stage(self, name, origin, owner):
        root = self.root / name
        root.mkdir()
        result = subprocess.run(
            [
                "bash",
                str(Path(__file__).resolve().parents[1] / "install-reference"),
                "--stage",
                str(root),
                "--origin",
                origin,
                "--owner",
                owner,
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        update.seed_skills(root / update.PROFILE, root / update.SKILLS)
        return root

    def test_real_installer_payload_update_keeps_the_operator_identity_and_generated_secrets(self):
        live = self.full_stage("installed-reference", "https://first.customer.example", "first-owner")
        release = self.full_stage("new-reference", "https://other.customer.example", "other-owner")
        self.write(
            release,
            update.RUNTIME / "server.ts",
            (release / update.RUNTIME / "server.ts").read_text() + "\n// Next fixture release\n",
        )
        update.write_manifest(release, "next")
        names = [
            "etc/ladybird-private-ui/instance.env",
            "etc/ladybird-private-ui/human-approval-token",
            "etc/ladybird-private-ui/attachment-link-key",
            "etc/ladybird-private-ui/dot-forwarder.json",
            "etc/nginx/snippets/ladybird-attachment-link-secret.nginx.conf",
            (update.RUNTIME / "DOT-TASK.md").as_posix(),
        ]
        before = {name: (live / name).read_bytes() for name in names}
        update.apply_release(live, release, self.root / "complete-backup", self.services, dependencies=lambda _: None)
        self.assertEqual({name: (live / name).read_bytes() for name in names}, before)
        self.assertIn("Next fixture release", (live / update.RUNTIME / "server.ts").read_text())

    def test_legacy_identity_is_migrated_by_the_update_and_rolled_back_without_resetting_auth(self):
        live = self.full_stage("legacy-reference", "https://legacy.customer.example", "legacy-owner")
        previous = self.full_stage("previous-reference", "https://legacy.customer.example", "legacy-owner")
        release = self.full_stage("next-reference", "https://foreign.customer.example", "foreign-owner")
        (live / update.MANIFEST).unlink()
        (live / "etc/ladybird-private-ui/instance.env").unlink()
        self.write(
            live, "etc/ladybird-private-ui/gateway.env", "LADYBIRD_PUBLIC_ORIGIN=https://legacy.customer.example\n"
        )
        self.write(
            live,
            "etc/ladybird-private-ui/connector.env",
            "LADYBIRD_DOT_OWNER=legacy-owner\nMCP_DEMO_PASSWORD=synthetic-private-value\n",
            0o600,
        )
        auth = self.write(live, "var/lib/ladybird-auth/identity.sqlite", b"synthetic enrolled identity", 0o600)
        before = (auth.read_bytes(), auth.stat().st_mtime_ns)
        self.services.fail_health = True
        with self.assertRaisesRegex(RuntimeError, "readiness"):
            update.apply_release(
                live,
                release,
                self.root / "legacy-failed-backup",
                self.services,
                previous=previous,
                dependencies=lambda _: None,
            )
        self.assertFalse((live / "etc/ladybird-private-ui/instance.env").exists())
        self.assertEqual((auth.read_bytes(), auth.stat().st_mtime_ns), before)
        update.apply_release(
            live,
            release,
            self.root / "legacy-success-backup",
            self.services,
            previous=previous,
            dependencies=lambda _: None,
        )
        identity = (live / "etc/ladybird-private-ui/instance.env").read_text()
        self.assertIn("https://legacy.customer.example", identity)
        self.assertIn("legacy-owner", identity)
        self.assertNotIn("foreign", identity)
        self.assertEqual((auth.read_bytes(), auth.stat().st_mtime_ns), before)

    def test_managed_skills_update_while_custom_supporting_files_remain_unchanged(self):
        asset = update.SKILLS / "fixture-guide/SKILL.md"
        target = update.PROFILE / "data/skills/fixture-guide/SKILL.md"
        self.write(self.live, asset, "original packaged guide")
        self.write(self.release, asset, "next packaged guide")
        self.write(self.live, target, "original packaged guide", 0o600)
        note = self.write(
            self.live, update.PROFILE / "data/skills/fixture-guide/references/user-note.md", "user note", 0o600
        )
        metadata = (note.read_bytes(), note.stat().st_mtime_ns)
        update.write_manifest(self.live, "old")
        update.write_manifest(self.release, "new")
        self.apply()
        self.assertEqual((self.live / target).read_text(), "next packaged guide")
        self.assertEqual((note.read_bytes(), note.stat().st_mtime_ns), metadata)

    def test_customized_native_skill_is_preserved_before_any_service_is_stopped(self):
        asset = update.SKILLS / "fixture-guide/SKILL.md"
        target = update.PROFILE / "data/skills/fixture-guide/SKILL.md"
        self.write(self.live, asset, "original packaged guide")
        self.write(self.release, asset, "next packaged guide")
        self.write(self.live, target, "operator edited guide", 0o600)
        update.write_manifest(self.live, "old")
        update.write_manifest(self.release, "new")
        with self.assertRaisesRegex(ValueError, "customized"):
            self.apply()
        self.assertEqual(self.services.events, [])
        self.assertEqual((self.live / target).read_text(), "operator edited guide")

    def test_published_older_skill_left_by_a_legacy_update_migrates_automatically(self):
        asset = update.SKILLS / "fixture-guide/SKILL.md"
        target = update.PROFILE / "data/skills/fixture-guide/SKILL.md"
        self.write(self.live, asset, "previous packaged guide")
        self.write(self.release, asset, "new packaged guide")
        self.write(self.live, target, "older published guide", 0o600)
        history = {
            "version": 1,
            "assets": {
                "fixture-guide/SKILL.md": [{"revision": "a" * 40, "sha256": update.sha(b"older published guide")}]
            },
        }
        self.write(self.release, update.RUNTIME / "packaged-skill-revisions.json", json.dumps(history))
        update.write_manifest(self.live, "old")
        update.write_manifest(self.release, "new")
        self.apply()
        self.assertEqual((self.live / target).read_text(), "new packaged guide")
        self.assertEqual(self.services.active, self.services.original)

    def test_published_skill_history_cannot_name_a_profile_or_permission_file(self):
        history = {"version": 1, "assets": {"../../permissions.json": []}}
        self.write(self.release, update.RUNTIME / "packaged-skill-revisions.json", json.dumps(history))
        update.write_manifest(self.release, "new")
        with self.assertRaisesRegex(ValueError, "published skill path"):
            self.apply()
        self.assertEqual(self.services.events, [])

    def test_startup_skill_provisioning_never_rewrites_an_existing_skill(self):
        source = self.root / "packaged-skills"
        profile = self.root / "new-profile"
        self.write(source, "fixture-guide/SKILL.md", "packaged guide")
        update.seed_skills(profile, source)
        target = profile / "data/skills/fixture-guide/SKILL.md"
        target.write_text("operator disabled or edited guide")
        metadata = target.stat().st_mtime_ns
        update.seed_skills(profile, source)
        self.assertEqual(target.read_text(), "operator disabled or edited guide")
        self.assertEqual(target.stat().st_mtime_ns, metadata)

    def test_validation_of_a_legacy_update_does_not_require_an_already_installed_manifest(self):
        services = update.SystemdServices()
        services.prepare_validation(self.root / "empty", {"native": None}, manifest_bytes=b"prepared manifest")
        self.assertEqual(services.expected_release, update.sha(b"prepared manifest"))

    def test_already_current_files_do_not_hide_a_stale_running_frontend(self):
        class AttestedServices(Services):
            def prepare_validation(self, _root, _manifest, **_options):
                pass

        self.apply()
        backend = AttestedServices()
        backend.fail_health = True
        result = update.apply_release(self.live, self.release, self.root / "stale-runtime-backup", backend)
        self.assertTrue(result["runtime_restart_repaired"])
        self.assertIn("stop", backend.events)
        self.assertEqual(backend.active, backend.original)

    def overlay_rename(self, source, target):
        if source == self.live / update.RUNTIME:
            raise OSError(errno.EXDEV, "Synthetic OverlayFS lower directory")
        return self.real_rename(source, target)

    def test_overlay_lower_directory_update_keeps_external_symlink_targets_untouched(self):
        external = self.write(self.root, "external-state/session.db", "external session", 0o600)
        (self.live / update.RUNTIME / "external-link").symlink_to(external.parent, target_is_directory=True)
        before = (external.read_bytes(), external.stat().st_mtime_ns)
        self.real_rename = Path.rename
        with patch.object(Path, "rename", autospec=True, side_effect=self.overlay_rename):
            self.apply()
        self.assertEqual((self.live / update.RUNTIME / "server.ts").read_text(), "new")
        self.assertEqual((external.read_bytes(), external.stat().st_mtime_ns), before)
        self.assertEqual(os.readlink(self.live / update.RUNTIME / "external-link"), str(external.parent))

    def test_overlay_partial_copy_failure_restores_the_previous_code_before_restart(self):
        original = update.atomic_write
        failed = False
        changed = []

        def write(path, data, expected, *args):
            nonlocal failed
            runtime_change = path.is_relative_to(self.live / update.RUNTIME) and data != expected
            if runtime_change and changed and not failed:
                self.assertEqual(changed[0][0].read_bytes(), changed[0][1])
                failed = True
                raise OSError("Synthetic partial runtime copy failure")
            result = original(path, data, expected, *args)
            if runtime_change:
                changed.append((path, data))
            return result

        before = self.state()
        self.real_rename = Path.rename
        with (
            patch.object(Path, "rename", autospec=True, side_effect=self.overlay_rename),
            patch.object(update, "atomic_write", side_effect=write),
        ):
            with self.assertRaisesRegex(OSError, "partial runtime"):
                self.apply()
        self.assertTrue(failed)
        self.assertEqual((self.live / update.RUNTIME / "server.ts").read_text(), "old")
        self.assertEqual(self.state(), before)
        self.assertEqual(self.services.active, self.services.original)

    def test_release_archive_is_deterministic_and_excludes_identity_and_user_state(self):
        native = self.native("archive-native")
        update.install_native_payload(self.release, native)
        self.write(self.release, update.RUNTIME / "DOT-TASK.md", "private operator instructions")
        self.write(self.release, "etc/ladybird-private-ui/human-approval-token", "private fixture token", 0o600)
        self.write(self.release, "var/lib/ladybird-auth/identity.sqlite", "private fixture identity", 0o600)
        update.write_manifest(self.release, "new")
        first, second = self.root / "first.tar.gz", self.root / "second.tar.gz"
        result = update.bundle_release(self.release, first)
        update.bundle_release(self.release, second)
        self.assertEqual(first.read_bytes(), second.read_bytes())
        with tarfile.open(first) as archive:
            names = archive.getnames()
        self.assertNotIn((update.RUNTIME / "DOT-TASK.md").as_posix(), names)
        self.assertFalse(any(name.startswith(("var/", "etc/ladybird-private-ui/")) for name in names))
        extracted = self.root / "extracted"
        update.unpack_release(first, result["sha256"], extracted)
        self.assertEqual(update.release_manifest(extracted), update.release_manifest(self.release))

    def test_bad_archive_checksum_does_not_extract_anything(self):
        archive = self.root / "release.tar.gz"
        update.bundle_release(self.release, archive)
        destination = self.root / "bad-checksum"
        with self.assertRaisesRegex(ValueError, "digest"):
            update.unpack_release(archive, "0" * 64, destination)
        self.assertFalse(destination.exists())

    def test_native_attestation_checks_the_actual_owned_executables(self):
        fixture = self.root / "attestation"
        fixture.mkdir()
        for name in ("Ladybird", "Hub"):
            shutil.copy2("/bin/sleep", fixture / name)
        script = (
            "import subprocess,sys,time; "
            "children=[subprocess.Popen([sys.argv[1]+'/'+n,'60']) for n in ('Ladybird','Hub')]; "
            "print('ready',flush=True); time.sleep(60)"
        )
        process = subprocess.Popen(
            [sys.executable, "-c", script, str(fixture)],
            stdout=subprocess.PIPE,
            text=True,
            start_new_session=True,
        )
        try:
            assert process.stdout is not None
            self.assertEqual(process.stdout.readline().strip(), "ready")
            expected = {name: update.file_sha(fixture / name) for name in ("Ladybird", "Hub")}
            update.attest_native(process.pid, expected)
            with self.assertRaisesRegex(RuntimeError, "differs"):
                update.attest_native(process.pid, {"Ladybird": "0" * 64, "Hub": expected["Hub"]})
        finally:
            os.killpg(process.pid, signal.SIGTERM)
            process.wait(timeout=5)
            if process.stdout:
                process.stdout.close()

    def test_archive_rejects_traversal_unmanaged_entries_links_and_duplicates(self):
        cases = (
            ("../escaped", None),
            ("etc/ladybird-private-ui/instance.env", None),
            ((update.NATIVE / "escape").as_posix(), "../../../../../../outside"),
            ((update.RUNTIME / "server.ts").as_posix(), "duplicate"),
        )
        for index, (name, link) in enumerate(cases):
            with self.subTest(name=name, link=link):
                archive = self.root / f"unsafe-{index}.tar.gz"
                with tarfile.open(archive, "w:gz") as output:
                    item = tarfile.TarInfo(name)
                    item.size = 1
                    if link and link != "duplicate":
                        item.type, item.linkname, item.size = tarfile.SYMTYPE, link, 0
                    output.addfile(item, io.BytesIO(b"x"))
                    if link == "duplicate":
                        output.addfile(item, io.BytesIO(b"x"))
                with self.assertRaises((ValueError, tarfile.FilterError)):
                    update.unpack_release(archive, update.file_sha(archive), self.root / f"unsafe-result-{index}")
        self.assertFalse((self.root / "escaped").exists())

    def test_overlay_concurrent_unknown_file_is_preserved_and_prevents_a_blind_restart(self):
        original = update.atomic_write
        concurrent = self.live / update.RUNTIME / "concurrent-note"
        changed = False

        def write(path, data, expected, *args):
            nonlocal changed
            result = original(path, data, expected, *args)
            if path.is_relative_to(self.live / update.RUNTIME) and not changed:
                changed = True
                concurrent.write_text("another operator owns this")
            return result

        self.real_rename = Path.rename
        with (
            patch.object(Path, "rename", autospec=True, side_effect=self.overlay_rename),
            patch.object(update, "atomic_write", side_effect=write),
        ):
            with self.assertRaisesRegex(ValueError, "Concurrent runtime change"):
                self.apply()
        self.assertEqual(concurrent.read_text(), "another operator owns this")
        self.assertEqual(self.services.active, set())
        self.assertFalse(json.loads((self.backup / "rollback.json").read_text())["restart_allowed"])


if __name__ == "__main__":
    unittest.main()
