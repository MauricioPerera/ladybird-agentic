import hashlib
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
            self.assertIn("include /etc/nginx/snippets/ladybird-auto-attachment-access.nginx.conf;", public)
            self.assertNotIn("location ^~ /ladybird/auto-attachments/", public)
            self.assertIn(
                "auth_request /internal/ladybird-auto-attachment-access;",
                (nginx / "ladybird-auto-attachment-access.nginx.conf").read_text(),
            )
            self.assertTrue((stage / "usr/local/libexec/ladybird-private-ui/published-attachment-router.ts").is_file())
            runtime = stage / "usr/local/libexec/ladybird-private-ui"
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


if __name__ == "__main__":
    unittest.main()
