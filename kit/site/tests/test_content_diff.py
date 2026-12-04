import json
import re
import sys
import unittest
from pathlib import Path

CHECKS = Path(__file__).resolve().parents[1] / 'checks'
sys.path.insert(0, str(CHECKS))

from content_diff import ROOT, Page, compare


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
