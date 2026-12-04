import json
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

CHECKS = Path(__file__).resolve().parents[1] / 'checks'
sys.path.insert(0, str(CHECKS))

from content_diff import ROOT, Page, compare, export_segments


class ContentDiffTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.old = (CHECKS / 'published-b740fe4.html.fixture').read_text()
        cls.pages = {lang: (ROOT / file).read_text() for lang, file in
                     [('en', 'docs/index.html'), ('ko', 'docs/ko/index.html')]}
        cls.facts = json.loads((CHECKS / 'facts.json').read_text())
        cls.readme = (ROOT / 'README.md').read_text()
        cls.expected = json.loads((CHECKS / 'content-diff-expected.json').read_text())

    def audit(self, pages=None, expected=None):
        return compare(self.old, self.pages if pages is None else pages, self.facts, self.readme,
                       self.expected if expected is None else expected)

    def changed(self, lang, html, message):
        self.assertTrue(html != self.pages[lang], 'Mutation did not change the generated HTML')
        problems, _, _ = self.audit({**self.pages, lang: html})
        self.assertTrue(any(message in problem for problem in problems), problems)

    def test_generated_routes_and_all_explained_changes(self):
        problems, explained, exported = self.audit()
        self.assertEqual(problems, [])
        self.assertCountEqual(explained, self.expected)
        self.assertEqual(sum(entry['reason'] == 'korean-writing C-11' for entry in explained), 14)
        for records in exported.values():
            self.assertEqual(sum(record['selector'] == '#results figure' for record in records), 2)
            results = next(record for record in records if record['selector'] == '#results')
            self.assertFalse(any('Amazon Lumberyard Bistro' in segment for segment in results['segments']))

    def test_removed_or_hidden_fact_fails(self):
        title = self.facts['title']
        mutated = re.sub(re.escape(title) + r'\s*</h1>', '</h1>', self.pages['en'], count=1)
        self.changed('en', mutated, 'title differs from facts')
        name = 'Sungkil Lee'
        self.changed('en', self.pages['en'].replace(name + '</li>', '<span hidden>' + name + '</span></li>', 1),
                     'missing or out-of-order author')

    def test_removed_credit_does_not_match_another_figure(self):
        mutated, count = re.subn(r'<p\b[^>]*>Amazon Lumberyard Bistro ©.*?</p>', '', self.pages['en'], count=1)
        self.assertEqual(count, 1)
        self.assertIn('Amazon Lumberyard Bistro ©', mutated)
        self.changed('en', mutated, 'results/figure[1]')

    def test_swapped_panels_and_changed_korean_caption_link_fail(self):
        a, b = 'method-pvhv-definition.svg', 'method-pvhv-edges.svg'
        mutated = self.pages['en'].replace(a, '~swap~').replace(b, a).replace('~swap~', b)
        self.changed('en', mutated, 'media-missing')
        old = 'https://creativecommons.org/licenses/by/3.0/'
        mutated = self.pages['ko'].replace(old, old.replace('3.0', '2.0'), 1)
        self.changed('ko', mutated, 'link-missing')

    def test_removed_translation_or_changed_bibtex_fails(self):
        page = Page(self.pages['ko'], 'ko')
        translation = next(node for node in page.walk(page.document)
                           if node.tag == 'div' and node.attrs.get('lang') == 'ko')
        text = page.plain(translation).strip()
        first = next(node for node in page.walk(translation) if node.tag == 'p')
        note = page.plain(first)
        self.assertTrue(text.startswith(note))
        mutated = self.pages['ko'].replace(note, '').replace(text.removeprefix(note).strip(), '')
        self.changed('ko', mutated, '"record": "abstract"')
        self.changed('en', self.pages['en'].replace('@article{kim2023pvhv,</span>', '@article{kim2023pvhx,</span>', 1),
                     'generated BibTeX differs')

    def test_stale_expected_entry_fails(self):
        stale = dict(lang='en', record='top', kind='missing', text='Imaginary change', reason='Test fixture')
        problems, _, _ = self.audit(expected=self.expected + [stale])
        self.assertEqual(len(problems), 1)
        self.assertIn('Stale expected difference', problems[0])

    def test_both_routes_keep_the_original_masthead_and_bibtex_names(self):
        for lang, page in self.pages.items():
            old = Page(self.old, lang, published=True)
            for selector in [
                lambda node: node.attrs.get('id') == 'top',
                lambda node: node.tag == 'pre',
            ]:
                with self.subTest(lang=lang):
                    original, = [node.attrs.get('aria-label') for node in old.walk(old.document) if selector(node)]
                    generated = Page(page, lang)
                    current, = [node.attrs.get('aria-label') for node in generated.walk(generated.document)
                                if selector(node)]
                    self.assertEqual(current, original)

    def test_changed_and_removed_aria_labels_fail_without_text_changes(self):
        self.changed('en', self.pages['en'].replace('aria-label="PVHV home"', 'aria-label="Changed home"', 1),
                     'aria-label-missing')
        self.changed('ko', self.pages['ko'].replace(' aria-label="섹션"', '', 1),
                     'aria-label-missing')


class ContentExportTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        for relative in [
            'README.md', 'docs/index.html', 'docs/ko/index.html', 'kit/site/checks/content_diff.py',
            'kit/site/checks/published-b740fe4.html.fixture', 'kit/site/checks/facts.json',
            'kit/site/checks/content-diff-expected.json',
            'kit/paper-kit/content/project.en.json', 'kit/paper-kit/content/project.ko.json',
        ]:
            target = self.root / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / relative, target)

    def export(self, destination):
        return subprocess.run(
            [sys.executable, '-B', 'kit/site/checks/content_diff.py', '--export', str(destination)],
            cwd=self.root, capture_output=True, text=True,
        )

    def test_existing_destination_is_never_replaced(self):
        destination = self.root / 'existing.json'
        destination.write_bytes(b'keep first')
        result = self.export(destination)
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn('File exists', result.stderr)
        self.assertEqual(destination.read_bytes(), b'keep first')

    def test_docs_and_kit_reject_even_unused_destinations_and_aliases(self):
        for name in ['docs', 'kit']:
            folder = self.root / name
            alias = self.root / (name + '-alias')
            alias.symlink_to(folder, target_is_directory=True)
            for parent in [folder, alias]:
                with self.subTest(parent=parent):
                    destination = parent / 'new.json'
                    result = self.export(destination)
                    self.assertEqual(result.returncode, 1, result.stderr)
                    self.assertIn('protected path', result.stderr)
                    self.assertFalse(destination.exists())

    def test_concurrent_exports_publish_only_one_complete_result(self):
        destination = self.root / '동시 export.json'
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(self.export, [destination, destination]))
        self.assertCountEqual([result.returncode for result in results], [0, 1])
        self.assertEqual(set(json.loads(destination.read_text())), {'en', 'ko'})
        self.assertEqual(set(self.root.iterdir()), {self.root / name for name in
                         ['README.md', 'docs', 'kit', destination.name]})

    def test_export_separates_authored_mount_notice_from_persistent_demo_text(self):
        destination = self.root / 'segments.json'
        result = self.export(destination)
        self.assertEqual(result.returncode, 0, result.stderr)
        for lang, records in json.loads(destination.read_text()).items():
            project = json.loads((self.root / f'kit/paper-kit/content/project.{lang}.json').read_text())
            section = next(block for block in project['sections'] if block['id'] == 'demo')
            mount = next(item for item in section['items'] if item['id'] == 'demo-root')
            demo = next(record for record in records if record['selector'] == '#demo')
            self.assertEqual(demo['mountNotice'], {
                'fallback': mount['fallback'], 'pending': mount['pending'],
            })
            self.assertNotIn(mount['fallback'], demo['segments'])
            self.assertIn(mount['note'], demo['segments'])

    def test_serialization_failure_leaves_no_partial_file_and_can_retry(self):
        directory = self.root / 'evidence'
        directory.mkdir()
        destination = directory / 'segments.json'

        def fail(value, file, **kwargs):
            file.write('partial')
            raise OSError('simulated write failure')

        with patch('content_diff.json.dump', side_effect=fail):
            with self.assertRaisesRegex(OSError, 'simulated write failure'):
                export_segments(destination, {'en': [], 'ko': []})
        self.assertEqual(list(directory.iterdir()), [])
        self.assertEqual(self.export(destination).returncode, 0)
        self.assertEqual(set(json.loads(destination.read_text())), {'en', 'ko'})
