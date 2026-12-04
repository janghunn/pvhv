import hashlib
import sys
import unittest
from pathlib import Path

CHECKS = Path(__file__).resolve().parents[1] / 'checks'
sys.path.insert(0, str(CHECKS))

from publish_set import BASELINE, ROOT, blob, git, html_urls, tree, validate


class PublishSetTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.baseline = tree(BASELINE)
        cls.files = {}
        cls.blobs = {}
        docs = ROOT / 'docs'
        for file in docs.rglob('*'):
            if file.is_file():
                cls.set_blob(cls.files, file.relative_to(docs).as_posix(), file.read_bytes())

    @classmethod
    def set_blob(cls, entries, name, content):
        # In-memory commit-style inventory. Tests do not write Git refs, objects or index entries.
        oid = hashlib.sha1(f'blob {len(content)}\0'.encode() + content).hexdigest()
        entries[name] = ('100644', 'blob', oid)
        cls.blobs[oid] = content

    def audit(self, entries):
        return validate(entries, self.baseline, lambda entry: self.blobs[entry[2]])

    def test_candidate_publish_set_is_complete(self):
        self.assertEqual(self.audit(self.files), [])

    def test_lazy_demo_data_src_resolves_in_both_routes(self):
        script = '/pvhv/assets/js/demo.js'
        for name in ['index.html', 'ko/index.html']:
            with self.subTest(name=name):
                html = self.blobs[self.files[name][2]]
                self.assertIn(f'data-src="{script}"'.encode(), html)
                self.assertIn(script, list(html_urls(html.decode())))
                entries = dict(self.files)
                missing = '/pvhv/assets/js/typo.js'
                self.set_blob(entries, name, html.replace(f'data-src="{script}"'.encode(),
                                                          f'data-src="{missing}"'.encode()))
                self.assertIn(f"docs/{name}: missing URL target '{missing}'", self.audit(entries))

    def test_baseline_reader_uses_git_blobs_even_when_working_html_differs(self):
        baseline = tree(BASELINE)
        expected = git('show', BASELINE + ':docs/index.html')
        self.assertEqual(blob(baseline['index.html']), expected)
        self.assertNotEqual(expected, (ROOT / 'docs/index.html').read_bytes())

    def test_rejects_development_file_even_as_a_regular_committed_blob(self):
        entries = dict(self.files)
        self.set_blob(entries, '_dev/x', b'a')
        self.assertIn('Unexpected published path: docs/_dev/x', self.audit(entries))

    def test_rejects_missing_image_manifest_payload_and_nojekyll(self):
        cases = {
            'assets/img/teaser.webp': 'Missing or changed host asset',
            'assets/demo/manifest.json': 'Missing or changed host asset',
            'assets/demo/blocks/geometry.bin': 'Missing or changed host asset',
            '.nojekyll': 'Missing published file',
        }
        for path, reason in cases.items():
            with self.subTest(path=path):
                entries = dict(self.files)
                del entries[path]
                self.assertIn(f'{reason}: docs/{path}', self.audit(entries))

    def test_checks_local_html_css_and_import_urls(self):
        for injection in [
            b'<img src="/pvhv/assets/img/missing.svg">',
            b'<img srcset="/pvhv/assets/img/teaser.webp 1x, /pvhv/assets/img/missing.svg 2x">',
            b'<style>body{background:url(/pvhv/assets/img/missing.svg)}</style>',
            b'<img src="/assets/img/teaser.webp">',
            b'<img src="/pvhv/assets//img/teaser.webp">',
        ]:
            with self.subTest(injection=injection):
                entries = dict(self.files)
                html = self.blobs[entries['index.html'][2]]
                self.set_blob(entries, 'index.html', html.replace(b'</body>', injection + b'</body>'))
                self.assertTrue(any('URL' in problem for problem in self.audit(entries)))
        for source in [b'import "./missing.ABC.js";', b'export {item} from "./missing.ABC.js";',
                       b'import{item}from"./missing.ABC.js"', b'import("./missing.ABC.js")']:
            with self.subTest(source=source):
                entries = dict(self.files)
                self.set_blob(entries, '_astro/test.ABC.js', source)
                self.assertIn("docs/_astro/test.ABC.js: missing URL target './missing.ABC.js'", self.audit(entries))

    def test_rejects_changed_host_bytes_and_nonempty_nojekyll(self):
        entries = dict(self.files)
        self.set_blob(entries, 'assets/js/demo.js', b'changed')
        self.assertIn('Missing or changed host asset: docs/assets/js/demo.js', self.audit(entries))
        entries = dict(self.files)
        self.set_blob(entries, '.nojekyll', b'changed')
        self.assertIn('docs/.nojekyll must be empty', self.audit(entries))

    def test_production_origin_urls_require_published_targets(self):
        image = 'https://janghunn.github.io/pvhv/assets/img/typo.webp'
        for tag in [f'<img src="{image}">', f'<meta property="og:image" content="{image}">',
                    '<link rel="canonical" href="https://janghunn.github.io/pvhv/missing/">']:
            with self.subTest(tag=tag):
                entries = dict(self.files)
                html = self.blobs[entries['index.html'][2]]
                self.set_blob(entries, 'index.html', html.replace(b'</head>', tag.encode() + b'</head>'))
                self.assertTrue(any('missing URL target' in problem for problem in self.audit(entries)))

        entries = dict(self.files)
        html = self.blobs[entries['index.html'][2]]
        tags = (
            '<img src="https://janghunn.github.io/pvhv/assets/img/teaser.webp?v=1">'
            '<link rel="canonical" href="https://janghunn.github.io/pvhv/ko/">'
            '<img src="https://janghunn.github.io.example.test/pvhv/assets/img/typo.webp">'
            '<img src="https://janghunn.github.io:444/pvhv/assets/img/typo.webp">'
        )
        self.set_blob(entries, 'index.html', html.replace(b'</head>', tags.encode() + b'</head>'))
        self.assertEqual(self.audit(entries), [])
