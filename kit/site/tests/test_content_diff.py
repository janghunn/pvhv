import json
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from html import escape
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
        cls.citation = (CHECKS / 'citation.bib').read_text(encoding='utf-8')

    def audit(self, pages=None, expected=None):
        return compare(self.old, self.pages if pages is None else pages, self.facts, self.readme,
                       self.expected if expected is None else expected, self.citation)

    def changed(self, lang, html, message):
        self.assertTrue(html != self.pages[lang], 'Mutation did not change the generated HTML')
        problems, _, _ = self.audit({**self.pages, lang: html})
        self.assertTrue(any(message in problem for problem in problems), problems)

    def test_generated_routes_and_all_explained_changes(self):
        problems, explained, exported = self.audit()
        self.assertEqual(problems, [])
        self.assertCountEqual(explained, self.expected)
        self.assertEqual(sum(entry['reason'] == 'korean-writing C-11' for entry in explained), 11)
        for lang, records in exported.items():
            self.assertEqual(sum(record['selector'] == '#results figure' for record in records), 2)
            old = Page(self.old, lang, published=True)
            original, _, _ = old.records()
            hero = next(record for record in records if record['selector'] == '#top')
            credits = next(record for record in records if record['selector'] == '#credits')
            self.assertTrue(all(segment in hero['segments'] for segment in original['takeaway'].text))
            self.assertEqual(sum('Amazon Lumberyard Bistro ©' in segment for segment in credits['segments']), 1)
            for record in records:
                if record['figure'] is not None:
                    self.assertFalse(any('Amazon Lumberyard Bistro ©' in segment or 'San Miguel 2.0 ©' in segment
                                         for segment in record['segments']))

    def test_takeaway_and_credits_are_preserved_in_their_new_locations(self):
        for lang, html in self.pages.items():
            with self.subTest(lang=lang):
                old = Page(self.old, lang, published=True)
                original, _, _ = old.records()
                page = Page(html, lang)
                divided, _, problems = page.records()
                self.assertEqual(problems, [])
                main = next(node for node in page.walk(page.document) if node.attrs.get('id') == 'main')
                ids = [child.attrs.get('id') for child in main.children if hasattr(child, 'attrs')]
                self.assertEqual(ids[ids.index('results') + 1], 'credits')
                self.assertNotIn('takeaway', ids)
                hero = next(node for node in page.walk(main) if node.attrs.get('id') == 'top')
                children = [child for child in hero.children if hasattr(child, 'attrs')]
                heading_index = next(index for index, child in enumerate(children) if child.tag == 'h1')
                takeaway = children[heading_index + 1]
                self.assertEqual((takeaway.tag, takeaway.attrs.get('id')), ('section', 'takeaway'))
                labels = [node for node in page.walk(takeaway) if node.tag == 'h2']
                self.assertEqual(len(labels), 1)
                self.assertEqual(labels[0].attrs.get('id'), 'takeaway-label')
                self.assertEqual(takeaway.attrs.get('aria-labelledby'), labels[0].attrs.get('id'))
                self.assertEqual(page.plain(labels[0]).strip(), {'en': 'Takeaway', 'ko': '요약'}[lang])
                nav = next(node for node in page.walk(page.document) if node.tag == 'nav')
                self.assertFalse(any(node.attrs.get('href') == '#credits' for node in page.walk(nav)))
                self.assertEqual(divided['credits'].text[2:], [
                    text for text in original['results/figure[1]'].text
                    if text.startswith(('San Miguel 2.0 ©', 'Amazon Lumberyard Bistro ©'))
                ])
                self.assertEqual(divided['credits'].links, original['results/figure[1]'].links)
                self.assertTrue(any(href.endswith('#credits') for href, _ in divided['footer'].links))

    def test_takeaway_can_be_nested_within_the_masthead(self):
        html = self.pages['en']
        nested, count = re.subn(r'(<section id="takeaway"[^>]*>.*?</section>)', r'<div><div>\1</div></div>',
                                html, count=1, flags=re.S)
        self.assertEqual(count, 1)
        problems, _, _ = self.audit({**self.pages, 'en': nested})
        self.assertEqual(problems, [])

    def test_takeaway_outside_the_masthead_is_rejected(self):
        html = self.pages['en']
        takeaway = re.search(r'<section id="takeaway"[^>]*>.*?</section>', html, re.S)[0]
        outside = html.replace(takeaway, '', 1).replace('</main>', '<div>' + takeaway + '</div></main>', 1)
        self.changed('en', outside, 'Expected #takeaway inside the masthead')

    def test_moving_the_credits_past_the_bibtex_fails(self):
        html = self.pages['en']
        credit_section = re.search(r'<section id="credits".*?</section>', html, re.S)[0]
        self.changed('en', html.replace(credit_section, '', 1).replace('</main>', credit_section + '</main>', 1),
                     'Unexpected section order in #main')

    def test_changed_or_missing_data_pending_is_an_unexplained_rendered_difference(self):
        for lang, html in self.pages.items():
            def replace_pending(opening):
                opening = re.sub(r' data-pending="[^"]*"', '', opening[0])
                return opening[:-1] + ' data-pending="Altered notice.">'

            with self.subTest(lang=lang):
                mutated = re.sub(r'<div id="demo-root"[^>]*>', replace_pending, html, count=1)
                self.changed(lang, mutated, '"state": "rendered"')
                self.changed(lang, re.sub(r' data-pending="[^"]*"', '', html, count=1),
                             'Stale expected difference')

    def test_removed_or_hidden_fact_fails(self):
        title = self.facts['title']
        mutated = re.sub(re.escape(title) + r'\s*</h1>', '</h1>', self.pages['en'], count=1)
        self.changed('en', mutated, 'title differs from facts')
        name = 'Sungkil Lee'
        self.changed('en', self.pages['en'].replace(name + '</li>', '<span hidden>' + name + '</span></li>', 1),
                     'missing or out-of-order author')

    def test_moved_credit_cannot_be_satisfied_by_the_wrong_record(self):
        credit = re.search(r'<li\b[^>]*>Amazon Lumberyard Bistro ©.*?</li>', self.pages['en'])[0]
        mutated = self.pages['en'].replace(credit, '', 1)
        mutated, count = re.subn(r'</figcaption>', '<p>' + credit.split('>', 1)[1].removesuffix('</li>') +
                                 '</p></figcaption>', mutated, count=1)
        self.assertEqual(count, 1)
        self.assertIn('Amazon Lumberyard Bistro ©', mutated)
        self.changed('en', mutated, '"record": "credits"')

    def test_swapped_panels_and_changed_korean_credit_link_fail(self):
        a, b = 'method-pvhv-definition.svg', 'method-pvhv-edges.svg'
        mutated = self.pages['en'].replace(a, '~swap~').replace(b, a).replace('~swap~', b)
        self.changed('en', mutated, 'media-missing')
        old = 'https://creativecommons.org/licenses/by/3.0/'
        mutated = self.pages['ko'].replace(old, old.replace('3.0', '2.0'), 1)
        self.changed('ko', mutated, 'Unexpected {"kind": "link-added", "href": "https://creativecommons.org/licenses/by/2.0/"')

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

    def test_published_bibtex_on_generated_pages_fails(self):
        for lang, html in self.pages.items():
            with self.subTest(lang=lang):
                mutated = re.sub(r'(<code\b[^>]*\bdata-pk="bibtex-code"[^>]*>).*?(</code>)',
                                 lambda match: match[1] + escape(self.facts['bibtex']) + match[2],
                                 html, count=1, flags=re.S)
                self.changed(lang, mutated, f'{lang}: generated BibTeX differs from citation.bib')

    def test_published_bibtex_in_readme_fails(self):
        readme, count = re.subn(r'(^```bibtex\n).*?(^```$)',
                                lambda match: match[1] + self.facts['bibtex'] + match[2],
                                self.readme, flags=re.M | re.S)
        self.assertEqual(count, 1)
        problems, _, _ = compare(self.old, self.pages, self.facts, readme, self.expected, self.citation)
        self.assertEqual(problems, [f'{lang}: README BibTeX differs from citation.bib' for lang in self.pages])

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
            'kit/site/checks/content-diff-expected.json', 'kit/site/checks/citation.bib',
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
