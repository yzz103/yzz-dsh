"""离线回归测试：调 node:test 单测 + 少量静态检查（不联网、不需要豆包账号）。

运行：python -m unittest discover -s tests -v
或：  python tests/test_gateway.py
"""
from __future__ import annotations

import re
import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

HOST_PATH = re.compile(r"[A-Za-z]:\\\\?(?:APP|DSH|Program Files)[\\/]")


class GatewayStaticTests(unittest.TestCase):
    def test_files_present(self):
        for name in [
            "gateway.mjs",
            "desktop-lenient.mjs",
            "lib/chat.mjs",
            "lib/session.mjs",
            "lib/vault.mjs",
            "lib/verify.mjs",
            "README.md",
            "CHANGELOG.md",
            "LICENSE",
        ]:
            self.assertTrue((ROOT / name).is_file(), f"缺文件: {name}")

    def test_version_constant(self):
        text = (ROOT / "gateway.mjs").read_text(encoding="utf-8")
        self.assertIn("export const VERSION = '1.0.0'", text)

    def test_no_host_specific_paths(self):
        """发布件里不能写死本机专属路径（换台机器就跑不了）。"""
        files = list(ROOT.glob("*.mjs")) + list((ROOT / "lib").glob("*.mjs"))
        for p in files:
            text = p.read_text(encoding="utf-8", errors="replace")
            self.assertIsNone(HOST_PATH.search(text), f"本机路径: {p}")


class GatewayNodeTests(unittest.TestCase):
    def test_node_suite(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("node 不在 PATH")
        r = subprocess.run(
            [node, "--test", "tests/gateway.test.mjs"],
            cwd=str(ROOT),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
        self.assertEqual(r.returncode, 0, (r.stdout or "")[-3000:] + (r.stderr or "")[-1000:])


if __name__ == "__main__":
    unittest.main()
