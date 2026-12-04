import subprocess
import unittest
from pathlib import Path

CHECKS = Path(__file__).resolve().parents[1] / 'checks'
ROOT = CHECKS.parents[2]


class BaselineFixturesTests(unittest.TestCase):
    def test_fixtures_match_published_git_bytes(self):
        available = subprocess.run(['git', 'cat-file', '-e', 'b740fe4^{commit}'], cwd=ROOT, capture_output=True)
        if available.returncode:
            self.skipTest('published Git commit unavailable')
        for target, source in [('facts.json', 'docs/_dev/facts.json'),
                               ('published-b740fe4.html.fixture', 'docs/index.html')]:
            with self.subTest(target=target):
                data = subprocess.check_output(['git', 'show', 'b740fe4:' + source], cwd=ROOT)
                self.assertEqual((CHECKS / target).read_bytes(), data)
