import hashlib
import shutil
import stat
import subprocess
import tempfile
import unittest

from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class ReferenceInstallerTests(unittest.TestCase):
    def run_installer(self, destination, *arguments):
        return subprocess.run(
            ["bash", str(ROOT / "install-reference"), "--stage", str(destination), *arguments],
            capture_output=True,
            text=True,
            check=False,
        )

    def test_private_source_skills_are_readable_by_the_service_after_staging(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            for name in ("PrivateMcpDot", "UnkernelSandboxMCP", "ArtifactBus"):
                shutil.copytree(
                    ROOT.parent / name,
                    root / "Tools" / name,
                    ignore=shutil.ignore_patterns("node_modules", "__pycache__", "test"),
                )
            source = root / "Tools/PrivateMcpDot"
            for name in ("skills", "native-skills"):
                for path in (source / name, *(source / name).rglob("*")):
                    path.chmod(0o700 if path.is_dir() else 0o600)
            stage = root / "stage"
            stage.mkdir()
            result = subprocess.run(
                ["bash", str(source / "install-reference"), "--stage", str(stage)],
                umask=0o077,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            relative = Path("native-skills/ladybird-connector-guide/SKILL.md")
            copied = stage / "usr/local/libexec/ladybird-private-ui" / relative
            self.assertEqual(stat.S_IMODE(copied.stat().st_mode), 0o644)
            self.assertEqual(stat.S_IMODE(copied.parent.stat().st_mode), 0o755)
            self.assertEqual(stat.S_IMODE((source / relative).stat().st_mode), 0o600)
            self.assertEqual(stat.S_IMODE((source / relative).parent.stat().st_mode), 0o700)

    def test_fresh_install_scopes_file_access_without_granting_browser_permissions(self):
        with tempfile.TemporaryDirectory() as temporary:
            stage = Path(temporary)
            result = self.run_installer(
                stage, "--origin", "https://browser.customer.example", "--owner", "customer", "--web-group", "nginx"
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            configuration = stage / "etc/ladybird-private-ui"
            nginx = stage / "etc/nginx/snippets"
            key_file = configuration / "attachment-link-key"
            secret_file = nginx / "ladybird-attachment-link-secret.nginx.conf"
            secret = key_file.read_text().strip()
            self.assertRegex(secret, r"^[a-f0-9]{64}$")
            self.assertEqual(stat.S_IMODE(key_file.stat().st_mode), 0o600)
            self.assertEqual(stat.S_IMODE(secret_file.stat().st_mode), 0o600)
            human_key = configuration / "human-approval-token"
            self.assertRegex(human_key.read_text().strip(), r"^[a-f0-9]{64}$")
            self.assertNotEqual(human_key.read_text().strip(), secret)
            self.assertEqual(stat.S_IMODE(human_key.stat().st_mode), 0o600)
            self.assertEqual(
                secret_file.read_text(),
                'secure_link_md5 "$secure_link_expires$uri $ladybird_attachment_grant ' + secret + '";\n',
            )
            self.assertIn(
                "2750 ladybird-ui nginx",
                (stage / "etc/tmpfiles.d/ladybird-attachments.conf").read_text(),
            )
            self.assertEqual(
                (configuration / "permissions.initial.json").read_text().strip(),
                '{"version":1,"revision":0,"administration":false,"rules":[]}',
            )
            self.assertIn("SELF_PDF_NOT_BEFORE=0", (configuration / "instance.env").read_text())
            self.assertIn(
                "LoadCredential=attachment-link-key:",
                (stage / "etc/systemd/system/ladybird-dot-forwarder.service").read_text(),
            )
            public = (nginx / "ladybird-private-mcp.nginx.conf").read_text()
            transport = (nginx / "ladybird-mcp-transport.nginx.conf").read_text()
            self.assertIn("proxy_buffering off;", transport)
            self.assertIn("proxy_http_version 1.1;", transport)
            self.assertIn("include /etc/nginx/snippets/ladybird-auto-attachment-access.nginx.conf;", public)
            self.assertNotIn("location ^~ /ladybird/auto-attachments/", public)
            self.assertIn(
                "auth_request /internal/ladybird-auto-attachment-access;",
                (nginx / "ladybird-auto-attachment-access.nginx.conf").read_text(),
            )
            self.assertTrue((stage / "usr/local/libexec/ladybird-private-ui/published-attachment-router.ts").is_file())
            runtime = stage / "usr/local/libexec/ladybird-private-ui"
            for name in (
                "generic_tab_review.py",
                "review-http.mjs",
                "native-resource-relay.mjs",
                "native-resource-client.mjs",
                "mcp-resource-http.mjs",
                "reference_update.py",
                "packaged-skill-revisions.json",
            ):
                self.assertEqual((runtime / name).read_bytes(), (ROOT / name).read_bytes())
            self.assertEqual(
                (runtime / "requirements-viewer.txt").read_bytes(), (ROOT / "requirements-viewer.txt").read_bytes()
            )
            self.assertFalse(
                (runtime / "viewer-venv").exists(), "Staging must not run pip or create a host environment"
            )
            self.assertNotIn(
                "--mcp-auto-approve", (stage / "usr/local/libexec/ladybird-private-ui/start-browser").read_text()
            )
            self.assertNotIn(
                "--mcp-max-tabs",
                (stage / "usr/local/libexec/ladybird-private-ui/start-browser").read_text(),
                "The installer must preserve Ladybird's native tab limit instead of tying capacity to profile count",
            )
            for unit in ("ladybird-private-browser.service", "ladybird-private-mcp-gateway.service"):
                self.assertIn("LoadCredential=human-approval-token:", (stage / "etc/systemd/system" / unit).read_text())
            first = hashlib.sha256(key_file.read_bytes()).digest()
            repeated = self.run_installer(stage)
            self.assertNotEqual(repeated.returncode, 0)
            self.assertIn("must be empty", repeated.stderr)
            self.assertEqual(hashlib.sha256(key_file.read_bytes()).digest(), first)

    def test_invalid_web_group_cannot_inject_a_tmpfiles_rule(self):
        for group in ("www-data\nd /etc 0777 root root", "../root", "$(id)", "", "a" * 33):
            with self.subTest(group=group), tempfile.TemporaryDirectory() as temporary:
                stage = Path(temporary)
                result = self.run_installer(stage, "--web-group", group)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(list(stage.iterdir()), [])

    def test_new_installations_get_independent_link_keys(self):
        keys = []
        for _ in range(2):
            with tempfile.TemporaryDirectory() as temporary:
                result = self.run_installer(Path(temporary))
                self.assertEqual(result.returncode, 0, result.stderr)
                keys.append((Path(temporary) / "etc/ladybird-private-ui/attachment-link-key").read_bytes())
        self.assertNotEqual(keys[0], keys[1])

    def test_fresh_services_require_the_shared_identity_before_startup(self):
        with tempfile.TemporaryDirectory() as temporary:
            stage = Path(temporary)
            result = self.run_installer(stage, "--origin", "https://second.customer.example", "--owner", "operator-two")
            self.assertEqual(result.returncode, 0, result.stderr)
            for name in ("ladybird-private-mcp-gateway", "codex-webhook", "ladybird-dot-forwarder"):
                unit = (stage / "etc/systemd/system" / (name + ".service")).read_text()
                self.assertIn("EnvironmentFile=/etc/ladybird-private-ui/instance.env\n", unit)
                self.assertIn("instance_config.py check-env", unit)
            check = stage / "usr/local/libexec/ladybird-private-ui/instance_config.py"
            self.assertTrue(check.is_file())

    def test_update_migrates_legacy_identity_without_resetting_user_state(self):
        with tempfile.TemporaryDirectory() as temporary:
            stage = Path(temporary)
            configuration = stage / "etc/ladybird-private-ui"
            configuration.mkdir(parents=True)
            (configuration / "gateway.env").write_text("LADYBIRD_PUBLIC_ORIGIN=https://legacy.customer.example\n")
            (configuration / "connector.env").write_text(
                'LADYBIRD_DOT_OWNER="legacy-operator"\nMCP_DEMO_PASSWORD=synthetic-private-secret\n'
            )
            state = {
                "var/lib/ladybird-ui/profile/data/Containers/custom/Ladybird.db": b"synthetic linked session",
                "var/lib/ladybird-permissions/permissions.json": b'{"revision":17,"rules":["synthetic"]}',
                "var/lib/ladybird-auth/identity.sqlite": b"synthetic encrypted seed",
                "var/lib/codex-webhook/events.sqlite": b"synthetic OAuth and subscriptions",
                "etc/ladybird-private-ui/human-approval-token": b"synthetic existing key",
                "etc/ladybird-private-ui/dot-forwarder.json": b'{"topic":"own-topic","notBefore":1234}',
            }
            for name, data in state.items():
                path = stage / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(data)
            result = self.run_installer(stage, "--update-instance")
            self.assertEqual(result.returncode, 0, result.stderr)
            instance = (configuration / "instance.env").read_text()
            self.assertIn("LADYBIRD_DOT_OWNER=legacy-operator\n", instance)
            self.assertIn("LADYBIRD_PUBLIC_ORIGIN=https://legacy.customer.example\n", instance)
            self.assertNotIn("synthetic-private-secret", instance)
            self.assertNotIn("SELF_PDF_NOT_BEFORE", instance)
            self.assertEqual(stat.S_IMODE((configuration / "instance.env").stat().st_mode), 0o600)
            for name, data in state.items():
                self.assertEqual((stage / name).read_bytes(), data, name)
            for name in ("ladybird-private-mcp-gateway", "codex-webhook", "ladybird-dot-forwarder"):
                dropin = stage / "etc/systemd/system" / (name + ".service.d/80-instance-environment.conf")
                self.assertIn("EnvironmentFile=/etc/ladybird-private-ui/instance.env", dropin.read_text())
            snapshot = {
                str(p.relative_to(stage)): (p.read_bytes(), p.stat().st_mtime_ns)
                for p in stage.rglob("*")
                if p.is_file()
            }
            repeated = self.run_installer(stage, "--update-instance")
            self.assertEqual(repeated.returncode, 0, repeated.stderr)
            self.assertEqual(
                snapshot,
                {
                    str(p.relative_to(stage)): (p.read_bytes(), p.stat().st_mtime_ns)
                    for p in stage.rglob("*")
                    if p.is_file()
                },
            )

    def test_update_staging_cannot_select_the_host_root(self):
        result = self.run_installer(Path("/"), "--update-instance")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Usage:", result.stderr)


if __name__ == "__main__":
    unittest.main()
