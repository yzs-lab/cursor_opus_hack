import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest


SCRIPT = Path(__file__).resolve().parents[1] / "glass-startup.py"
KEY = "cursor.experimental.startupConnectTransport"


class GlassStartupTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.home = Path(temporary.name)
        user = self.home / "Library/Application Support/Cursor/User"
        user.mkdir(parents=True)
        self.settings = user / "settings.json"
        self.backup = user / "globalStorage/cursor-opus-hack-backups/glass-startup.json"

    def cli(self, action, *, success=True):
        result = subprocess.run(
            [sys.executable, "-B", str(SCRIPT), action], cwd=self.home,
            env={**os.environ, "HOME": str(self.home)}, capture_output=True, text=True,
        )
        self.assertEqual(result.returncode == 0, success, result.stdout + result.stderr)

    def snapshot(self):
        return {p: (p.stat().st_mtime_ns, p.read_bytes()) for p in self.home.rglob("*") if p.is_file()}

    def test_jsonc_round_trip_and_idempotence(self):
        comment = f'// "{KEY}": true'
        nested = {"url": "https://example.org", KEY: True}
        original = '{\n  ' + comment + '\n  "nested": ' + json.dumps(nested) + ', /* keep */\n}\n'
        original_bytes = original.replace("\n", "\r\n").encode()
        self.settings.write_bytes(original_bytes)
        self.cli("install")
        installed = self.settings.read_text()
        self.assertIn(comment, installed)
        self.assertIn("/* keep */", installed)
        clean = installed.replace(comment, "").replace("/* keep */", "")
        self.assertEqual(json.loads(re.sub(r",\s*}$", "}", clean)), {"nested": nested, KEY: False})
        self.assertTrue(self.backup.is_file())
        before = self.snapshot()
        self.cli("install")
        self.cli("check")
        self.assertEqual(self.snapshot(), before)
        self.cli("uninstall")
        self.assertEqual(self.settings.read_bytes(), original_bytes)
        self.assertFalse(self.backup.exists())

    def test_preserves_existing_choice_without_claiming_it(self):
        for value in (True, False):
            with self.subTest(value=value):
                self.settings.write_text(json.dumps({KEY: value}))
                before = self.snapshot()
                self.cli("install")
                self.cli("check")
                self.cli("uninstall")
                self.assertEqual(self.snapshot(), before)

    def test_uninstall_preserves_unrelated_edits(self):
        original = '{\n  "editor.fontSize": 13\n}\n'
        self.settings.write_text(original)
        self.cli("install")
        self.assertIs(json.loads(self.settings.read_text())[KEY], False)
        self.settings.write_text(self.settings.read_text().replace("13", "15"))
        self.cli("uninstall")
        self.assertEqual(self.settings.read_text(), original.replace("13", "15"))

    def test_uninstall_preserves_changed_choice(self):
        self.settings.write_text("{}")
        self.cli("install")
        self.assertIs(json.loads(self.settings.read_text())[KEY], False)
        changed = self.settings.read_text().replace("false", "true")
        self.settings.write_text(changed)
        self.cli("uninstall")
        self.assertEqual(self.settings.read_text(), changed)

    def test_rejects_invalid_settings_without_writing(self):
        for content in ('{"editor.fontSize":', '{"cursor.experimental.startupConnectTransport": "off"}'):
            with self.subTest(content=content):
                self.settings.write_text(content)
                before = self.snapshot()
                self.cli("install", success=False)
                self.cli("uninstall")
                self.assertEqual(self.snapshot(), before)

    def test_missing_file_is_created_only_on_install_and_removed_on_uninstall(self):
        before = self.snapshot()
        self.cli("check", success=False)
        self.assertEqual(self.snapshot(), before)
        self.cli("install")
        self.assertEqual(self.settings.stat().st_mode & 0o777, 0o600)
        self.assertEqual(json.loads(self.settings.read_text()), {KEY: False})
        self.cli("uninstall")
        self.assertFalse(self.settings.exists())
