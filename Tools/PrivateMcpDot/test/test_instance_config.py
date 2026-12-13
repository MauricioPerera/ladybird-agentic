import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest

from importlib.machinery import SourceFileLoader
from pathlib import Path
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / "instance_config.py"
spec = importlib.util.spec_from_file_location("instance_config", SCRIPT)
assert spec is not None and isinstance(spec.loader, SourceFileLoader)
configuration = importlib.util.module_from_spec(spec)
spec.loader.exec_module(configuration)
IDENTITY = {"LADYBIRD_PUBLIC_ORIGIN": "https://browser.customer.example", "LADYBIRD_DOT_OWNER": "customer-42"}


def snapshot(root):
    return {str(p.relative_to(root)): (p.read_bytes(), p.stat().st_mode) for p in root.rglob("*") if p.is_file()}


class InstanceConfigurationTests(unittest.TestCase):
    def test_rootless_identity_reader_uses_original_service_uid_and_only_identity_keys(self):
        selected = os.getpid()
        reply = subprocess.CompletedProcess([], 0, stdout=str(selected))
        with (
            patch.object(Path, "read_bytes", side_effect=PermissionError),
            patch.object(
                configuration.subprocess,
                "run",
                side_effect=[reply, subprocess.CompletedProcess([], 0, stdout=json.dumps(IDENTITY)), reply],
            ) as calls,
        ):
            self.assertEqual(configuration.running_identity("codex-webhook"), IDENTITY)
        call = calls.call_args_list[1]
        self.assertEqual(call.kwargs["user"], os.getuid())
        self.assertEqual(call.kwargs["group"], os.getgid())
        self.assertEqual(call.kwargs["extra_groups"], [])
        self.assertEqual(call.kwargs["cwd"], "/")
        self.assertNotIn("MCP_DEMO_PASSWORD", call.kwargs["env"])

    def test_rootless_identity_reader_rejects_unexpected_secret_fields(self):
        reply = subprocess.CompletedProcess([], 0, stdout=str(os.getpid()))
        with (
            patch.object(Path, "read_bytes", side_effect=PermissionError),
            patch.object(
                configuration.subprocess,
                "run",
                side_effect=[
                    reply,
                    subprocess.CompletedProcess([], 0, stdout=json.dumps(IDENTITY | {"PASSWORD": "fictitious"})),
                ],
            ),
        ):
            with self.assertRaisesRegex(ValueError, "Invalid service identity response"):
                configuration.running_identity("codex-webhook")

    def test_service_preflight_requires_valid_origin_and_operator(self):
        for changes in ({}, {"LADYBIRD_DOT_OWNER": "other-customer"}):
            env = {k: v for k, v in os.environ.items() if k not in configuration.KEYS}
            env.update(IDENTITY | changes)
            result = subprocess.run(
                [sys.executable, "-I", "-B", str(SCRIPT), "check-env"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
        for key, value in [
            ("LADYBIRD_DOT_OWNER", None),
            ("LADYBIRD_DOT_OWNER", "$(id)"),
            ("LADYBIRD_DOT_OWNER", "name\nOTHER=value"),
            ("LADYBIRD_PUBLIC_ORIGIN", None),
            ("LADYBIRD_PUBLIC_ORIGIN", "http://browser.customer.example"),
            ("LADYBIRD_PUBLIC_ORIGIN", "https://browser.customer.example/path"),
        ]:
            with self.subTest(key=key, value=value):
                env = {k: v for k, v in os.environ.items() if k not in configuration.KEYS}
                env.update(IDENTITY)
                if value is None:
                    del env[key]
                else:
                    env[key] = value
                result = subprocess.run(
                    [sys.executable, "-I", "-B", str(SCRIPT), "check-env"],
                    env=env,
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertNotEqual(result.returncode, 0)

    def test_live_legacy_identity_is_imported_without_copying_secrets_or_restarting_services(self):
        env = dict(os.environ, **IDENTITY, MCP_DEMO_PASSWORD="synthetic-not-for-the-gateway")
        with subprocess.Popen(
            [sys.executable, "-c", "import sys; print('ready',flush=True); sys.stdin.read()"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            env=env,
        ) as child:
            assert child.stdout is not None
            self.assertEqual(child.stdout.readline().strip(), b"ready")
            reply = subprocess.CompletedProcess([], 0, stdout=str(child.pid) + "\n")
            with patch.object(configuration.subprocess, "run", return_value=reply) as calls:
                identity = configuration.running_identity("codex-webhook")
            self.assertEqual(identity, IDENTITY)
            for call in calls.call_args_list:
                self.assertEqual(call.args[0], ["systemctl", "show", "codex-webhook", "-p", "MainPID", "--value"])
            child.communicate()
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            with patch.object(configuration.subprocess, "run") as calls:
                configuration.configure(root, live=[identity])
                calls.assert_not_called()
            text = (root / configuration.CONFIGURATION).read_text()
            self.assertNotIn("MCP_DEMO_PASSWORD", text)
            self.assertEqual(configuration.read_identity(root / configuration.CONFIGURATION), IDENTITY)

    def test_running_service_generation_change_is_rejected(self):
        with patch.object(
            configuration.subprocess,
            "run",
            side_effect=[
                subprocess.CompletedProcess([], 0, stdout=str(os.getpid())),
                subprocess.CompletedProcess([], 0, stdout="0"),
            ],
        ):
            with self.assertRaisesRegex(ValueError, "Service changed"):
                configuration.running_identity("codex-webhook")

    def test_reused_pid_with_changed_start_time_is_rejected(self):
        reply = subprocess.CompletedProcess([], 0, stdout=str(os.getpid()))
        first = "fixture) " + " ".join(["0"] * 19 + ["1"])
        second = "fixture) " + " ".join(["0"] * 19 + ["2"])
        with (
            patch.object(configuration.subprocess, "run", return_value=reply),
            patch.object(Path, "read_text", side_effect=[first, second]),
        ):
            with self.assertRaisesRegex(ValueError, "Service changed"):
                configuration.running_identity("codex-webhook")

    def test_existing_configuration_cutoff_and_metadata_are_preserved(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            path = root / configuration.CONFIGURATION
            path.parent.mkdir(parents=True)
            original = (
                "# own installation\nLADYBIRD_PUBLIC_ORIGIN='https://browser.customer.example'\n"
                'LADYBIRD_DOT_OWNER="customer-42"\nLADYBIRD_DOT_SELF_PDF_NOT_BEFORE=123456\n'
            )
            path.write_text(original)
            path.chmod(0o640)
            timestamp = path.stat().st_mtime_ns
            configuration.configure(root, live=[IDENTITY])
            self.assertEqual(path.read_text(), original)
            self.assertEqual(path.stat().st_mtime_ns, timestamp)
            self.assertEqual(path.stat().st_mode & 0o777, 0o640)

    def test_conflicting_identity_never_silently_reassigns_an_installation(self):
        for conflict in (
            {"LADYBIRD_DOT_OWNER": "different"},
            {"LADYBIRD_PUBLIC_ORIGIN": "https://different.customer.example"},
        ):
            with self.subTest(conflict=conflict), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                configuration.configure(root, IDENTITY)
                before = snapshot(root)
                with self.assertRaisesRegex(ValueError, "conflicts"):
                    configuration.configure(root, conflict, live=[IDENTITY])
                self.assertEqual(snapshot(root), before)

    def test_missing_identity_does_not_read_the_host_or_create_a_demo_account(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            with patch.object(configuration.subprocess, "run") as calls:
                with self.assertRaises(ValueError):
                    configuration.configure(root)
                calls.assert_not_called()
            self.assertEqual(list(root.iterdir()), [])

    def test_environment_files_are_parsed_without_shell_expansion(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            path = root / "etc/ladybird-private-ui/connector.env"
            path.parent.mkdir(parents=True)
            path.write_text("LADYBIRD_DOT_OWNER=$(touch injected)\n")
            with self.assertRaises(ValueError):
                configuration.configure(root, {configuration.KEYS[0]: IDENTITY[configuration.KEYS[0]]})
            self.assertFalse((root / "injected").exists())
            path.write_text("LADYBIRD_DOT_OWNER=one\nLADYBIRD_DOT_OWNER=two\n")
            with self.assertRaisesRegex(ValueError, "Ambiguous"):
                configuration.configure(root, IDENTITY)

    def test_symlink_targets_and_custom_managed_dropins_are_not_overwritten(self):
        for kind in ("symlink-parent", "symlink-runtime", "custom-dropin"):
            with self.subTest(kind=kind), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary) / "root"
                root.mkdir()
                outside = Path(temporary) / "outside"
                outside.mkdir()
                if kind == "symlink-parent":
                    (root / "etc").symlink_to(outside, target_is_directory=True)
                elif kind == "symlink-runtime":
                    path = root / configuration.RUNTIME
                    path.parent.mkdir(parents=True)
                    (outside / "kept").write_text("preserve")
                    path.symlink_to(outside / "kept")
                else:
                    path = root / "etc/systemd/system/codex-webhook.service.d/80-instance-environment.conf"
                    path.parent.mkdir(parents=True)
                    path.write_text("[Service]\n# own customization\n")
                before = snapshot(root), snapshot(outside)
                with self.assertRaises(ValueError):
                    configuration.configure(root, IDENTITY)
                self.assertEqual((snapshot(root), snapshot(outside)), before)

    def test_partial_write_failure_restores_known_configuration(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            path = root / configuration.CONFIGURATION
            path.parent.mkdir(parents=True)
            path.write_text("LADYBIRD_PUBLIC_ORIGIN=https://browser.customer.example\n# preserve this\n")
            path.chmod(0o640)
            before = snapshot(root)
            replace = configuration.os.replace
            attempts = 0

            def fail_second(*args):
                nonlocal attempts
                attempts += 1
                if attempts == 2:
                    raise OSError("Injected replacement failure")
                return replace(*args)

            with patch.object(configuration.os, "replace", side_effect=fail_second):
                with self.assertRaises(OSError):
                    configuration.configure(root, IDENTITY)
            self.assertEqual(snapshot(root), before)
            self.assertFalse(list(root.rglob(".instance-*")))

    def test_later_changes_are_not_overwritten_during_update(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            runtime = root / configuration.RUNTIME
            runtime.parent.mkdir(parents=True)
            runtime.write_bytes(b"old code")
            write = configuration.atomic_write

            def concurrent_change(path, *args):
                write(path, *args)
                if path == root / configuration.CONFIGURATION:
                    runtime.write_bytes(b"later code")

            with patch.object(configuration, "atomic_write", side_effect=concurrent_change):
                with self.assertRaisesRegex(RuntimeError, "Configuration changed"):
                    configuration.configure(root, IDENTITY)
            self.assertEqual(runtime.read_bytes(), b"later code")
            self.assertFalse((root / configuration.CONFIGURATION).exists())


if __name__ == "__main__":
    unittest.main()
