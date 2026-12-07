"""Compare the published PVHV page and both generated routes."""
import argparse
import json
import os
import re
import sys
from collections import Counter
from dataclasses import dataclass, field
from difflib import SequenceMatcher
from html.parser import HTMLParser
from pathlib import Path
from tempfile import NamedTemporaryFile
from urllib.parse import urljoin

CHECKS = Path(__file__).resolve().parent
ROOT = CHECKS.parents[2]
SECTIONS = ('top', 'overview', 'takeaway', 'abstract', 'method', 'demo', 'results', 'credits', 'reimplementation', 'bibtex')
PUBLISHED_DISCLAIMERS = (
    "Re-implementation (2026), not the code used for the paper's experiments.",
    '재구현(2026)이며, 논문 실험에 쓰인 코드가 아닙니다.',
)
VOID = set('area base br col embed hr img input link meta param source track wbr'.split())
INLINE = {'b', 'code', 'em', 'i', 'span', 'strong', 'sub', 'sup'}
HIDDEN_STYLE = re.compile(
    r'(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:!\s*important\s*)?(?:;|$)',
    re.IGNORECASE,
)


def normalize(text):
    return ' '.join(text.split())


@dataclass(eq=False)
class Element:
    tag: str
    attrs: dict = field(default_factory=dict)
    children: list = field(default_factory=list)


class Parser(HTMLParser):
    def __init__(self, html):
        super().__init__()
        self.document = Element('document')
        self.stack = [self.document]
        self.feed(html)
        self.close()
        if len(self.stack) != 1:
            raise ValueError(f'Unclosed element <{self.stack[-1].tag}>')

    def handle_starttag(self, tag, attrs):
        node = Element(tag, dict(attrs))
        self.stack[-1].children.append(node)
        if tag not in VOID:
            self.stack.append(node)

    def handle_startendtag(self, tag, attrs):
        self.stack[-1].children.append(Element(tag, dict(attrs)))

    def handle_endtag(self, tag):
        if self.stack[-1].tag != tag:
            raise ValueError(f'Unexpected closing tag </{tag}>')
        self.stack.pop()

    def handle_data(self, data):
        self.stack[-1].children.append(data)


@dataclass
class Record:
    selector: str
    text: list
    links: list
    media: list
    labels: list
    mount_notice: dict = field(default_factory=dict)


class Page:
    def __init__(self, html, lang, published=False):
        self.document = Parser(html).document
        self.published = published
        self.url = 'https://janghunn.github.io/pvhv/' + ('ko/' if lang == 'ko' and not published else '')
        if published and lang == 'ko':
            self.translate(self.document)

    def translate(self, node):
        for original, translated in [('aria-label', 'data-ko-label'), ('alt', 'data-ko-alt')]:
            if translated in node.attrs:
                node.attrs[original] = node.attrs[translated]
        if 'data-ko-only' in node.attrs:
            del node.attrs['data-ko-only']
            node.attrs.pop('hidden', None)
        if 'data-ko' in node.attrs:
            value = node.attrs['data-ko']
            node.children = Parser(value).document.children if 'data-html' in node.attrs else [value]
        if 'data-lang-toggle' in node.attrs:
            node.children = ['English']
        for child in node.children:
            if isinstance(child, Element):
                self.translate(child)

    def visible(self, node):
        classes = (node.attrs.get('class') or '').split()
        if node.tag in {'head', 'script', 'style', 'template', 'noscript'}:
            return False
        if {'data-ko-only', 'hidden'}.intersection(node.attrs):
            return False
        return (node.attrs.get('aria-hidden') != 'true'
                and not HIDDEN_STYLE.search(node.attrs.get('style') or '')
                and not {'hidden', 'invisible', 'visually-hidden'}.intersection(classes)
                and ('sr-only' not in classes or
                     (node.tag == 'a' and node.attrs.get('href') == '#main' and 'focus:not-sr-only' in classes)))

    def walk(self, node, excluded=frozenset(), visible_only=True):
        if node not in excluded and (not visible_only or self.visible(node)):
            yield node
            for child in node.children:
                if isinstance(child, Element):
                    yield from self.walk(child, excluded, visible_only)

    def plain(self, node):
        if not self.visible(node):
            return ''
        return ''.join(self.plain(child) if isinstance(child, Element) else child for child in node.children)

    def segments(self, node, excluded):
        if node in excluded or not self.visible(node):
            return
        pending = ''

        def inline(element):
            link_in_text = element.tag == 'a' and (
                node.tag in {'p', 'figcaption', 'li'} or 'credit' in node.attrs.get('class', '').split())
            return (element.tag in INLINE or link_in_text) and not (
                {'panel-title', 'credit', 'block'}.intersection(element.attrs.get('class', '').split()))

        for child in node.children:
            if not isinstance(child, Element):
                pending += child
            elif child not in excluded and self.visible(child):
                if inline(child):
                    pending += self.plain(child)
                else:
                    if value := normalize(pending):
                        yield value
                    pending = ''
                    yield from self.segments(child, excluded)
        if value := normalize(pending):
            yield value

    def record(self, selector, node, excluded=frozenset()):
        descendants = list(self.walk(node, excluded))
        text = list(self.segments(node, excluded))
        if self.published and node.tag == 'figure':
            # Compare the published caption and its repeated disclaimer separately.
            for index, segment in enumerate(text):
                suffix = next((sentence for sentence in PUBLISHED_DISCLAIMERS if segment.endswith(' ' + sentence)), None)
                if suffix:
                    text[index:index + 1] = [segment.removesuffix(' ' + suffix), suffix]
                    break
        notice = {}
        if selector == '#demo':
            mount = next((element for element in descendants if element.attrs.get('id') == 'demo-root'), None)
            if mount:
                slot = next((child for child in mount.children if isinstance(child, Element) and
                             'slot-box' in child.attrs.get('class', '').split() and self.visible(child)), None)
                if slot and (fallback := normalize(self.plain(slot))):
                    notice['fallback'] = fallback
                if 'data-pending' in mount.attrs:
                    notice['pending'] = normalize(mount.attrs['data-pending'] or '')
        return Record(selector, text,
                      [(urljoin(self.url, element.attrs['href']), normalize(self.plain(element)))
                       for element in descendants if element.tag == 'a' and 'href' in element.attrs],
                      [(urljoin(self.url, element.attrs['src']), element.attrs.get('alt'))
                       for element in descendants if element.tag == 'img' and 'src' in element.attrs],
                      [(element.tag, normalize(element.attrs['aria-label'] or ''))
                       for element in descendants if 'aria-label' in element.attrs], notice)

    def records(self):
        all_elements = list(self.walk(self.document, visible_only=False))
        visible = set(self.walk(self.document))
        records, headings, problems = {}, {}, []
        masthead = None
        for name in ('header', 'footer', 'skip', 'main', *SECTIONS):
            if self.published and name == 'credits':
                continue
            if name == 'skip':
                selector = 'a[href="#main"]'
                matches = [node for node in all_elements if node.tag == 'a' and node.attrs.get('href') == '#main']
            elif name in ('header', 'footer'):
                selector = name
                matches = [node for node in all_elements if node.tag == name]
            else:
                selector = '#' + name
                matches = [node for node in all_elements if node.attrs.get('id') == name]
            if len(matches) != 1 or matches[0] not in visible:
                problems.append(f'Expected one visible {selector}, found {len(matches)}')
                continue
            node = matches[0]
            if name == 'top':
                masthead = node
            if name == 'takeaway' and not self.published:
                if masthead is None or node not in self.walk(masthead):
                    problems.append('Expected #takeaway inside the masthead')
                continue  # Its text belongs to the new #top record.
            if name == 'main':
                if node.tag != 'main':
                    problems.append('Expected #main to be a main element')
                omitted = 'credits' if self.published else 'takeaway'
                expected_sections = [section for section in SECTIONS if section != omitted]
                actual_sections = [child.attrs.get('id') for child in node.children
                                   if isinstance(child, Element) and self.visible(child)]
                if actual_sections != expected_sections:
                    problems.append(f'Unexpected section order in #main: {actual_sections}')
                continue
            if name in SECTIONS:
                if self.published and node.tag != 'section':
                    problems.append(f'Expected a published section for {selector}')
                if name in ('overview', 'takeaway'):
                    headings[name] = node.attrs.get('aria-label')
                else:
                    tag = 'h1' if name == 'top' else 'h2'
                    children = [child for child in self.walk(node) if child.tag == tag]
                    if len(children) == 1:
                        headings[name] = normalize(self.plain(children[0]))
                    else:
                        problems.append(f'Expected one visible {tag} in {selector}')
            figures = [child for child in self.walk(node) if child.tag == 'figure']
            records[name] = self.record(selector, node, set(figures))
            if name == 'demo' and 'fallback' not in records[name].mount_notice:
                problems.append('Expected a visible direct demo mount fallback')
            for index, figure in enumerate(figures, start=1):
                records[f'{name}/figure[{index}]'] = self.record(selector + ' figure', figure)
        return records, headings, problems

    def texts(self, match):
        return [self.plain(node) for node in self.walk(self.document) if match(node)]


def consume(segment, available):
    for index, candidate in enumerate(available):
        start = candidate.find(segment)
        if start >= 0:
            available[index:index + 1] = [candidate[:start], candidate[start + len(segment):]]
            return True
    return False


def text_changes(old, new):
    remaining = list(new)
    for segment in sorted(old, key=len, reverse=True):
        if not consume(segment, remaining):
            yield dict(kind='missing', text=segment)
    for segment in remaining:
        if segment := normalize(segment):
            yield dict(kind='added', text=segment)


def ordered_changes(old, new, kind, key, label):
    matcher = SequenceMatcher(a=old, b=new, autojunk=False)
    for op, i, j, k, l in matcher.get_opcodes():
        if op != 'equal':
            for address, text in old[i:j]:
                yield {'kind': kind + '-missing', key: address, label: text}
            for address, text in new[k:l]:
                yield {'kind': kind + '-added', key: address, label: text}


def korean_comma_changes(old, new, entries):
    # Apply a listed deletion only to a complete segment still present on the new page.
    changes = []
    remaining = Counter(entry['text'] for entry in entries if entry['reason'] == 'korean-writing C-11')

    def corrected(segment, candidates):
        text = segment
        used = Counter()
        for comma, count in remaining.items():
            if count and comma.endswith(',') and comma in text:
                text = text.replace(comma, comma[:-1], count)
                used[comma] = segment.count(comma) - text.count(comma)
        if text != segment and any(text in candidate for candidate in candidates if candidate is not None):
            for comma, count in used.items():
                remaining[comma] -= count
                changes.extend(dict(kind='missing', text=comma) for _ in range(count))
            return text
        return segment

    text = [corrected(segment, new.text) for segment in old.text]
    media = [(src, corrected(alt, [candidate for address, candidate in new.media if address == src])
              if alt is not None else None) for src, alt in old.media]
    return Record(old.selector, text, old.links, media, old.labels, old.mount_notice), changes


def changes(old, new, entries):
    old, commas = korean_comma_changes(old, new, entries)
    yield from commas
    yield from text_changes(old.text, new.text)
    yield from ordered_changes(old.links, new.links, 'link', 'href', 'label')
    yield from ordered_changes(old.media, new.media, 'media', 'src', 'alt')
    yield from ordered_changes(old.labels, new.labels, 'aria-label', 'tag', 'label')
    old_pending = old.mount_notice.get('pending')
    new_pending = new.mount_notice.get('pending')
    if old_pending != new_pending:
        if old_pending is not None:
            yield dict(kind='missing', text=old_pending, state='rendered')
        if new_pending is not None:
            yield dict(kind='added', text=new_pending, state='rendered')


def compare(published, pages, facts, readme, expected, citation):
    problems, explained, exported = [], [], {}
    unused = list(expected)
    empty_record = Record('', [], [], [], [])
    citations = re.findall(r'^\x60\x60\x60bibtex\n(.*?)^\x60\x60\x60$', readme, flags=re.M | re.S)
    approved = [citation.removesuffix('\n')]

    for lang, html in pages.items():
        old, new = Page(published, lang, published=True), Page(html, lang)
        a, headings_a, old_errors = old.records()
        b, headings_b, new_errors = new.records()
        problems.extend(f'{lang}: {error}' for error in old_errors + new_errors)
        for name in SECTIONS:
            if name not in ('takeaway', 'credits') and headings_a.get(name) != headings_b.get(name):
                problems.append(f'{lang}: heading or label changed in #{name}')
        if [name for name in a if name != 'takeaway'] != [name for name in b if name != 'credits']:
            problems.append(f'{lang}: record/figure structure differs: {list(a)} vs {list(b)}')
        for name in dict.fromkeys((*a, *b)):
            entries = [entry for entry in unused if entry['lang'] == lang and entry['record'] == name]
            for difference in changes(a.get(name, empty_record), b.get(name, empty_record), entries):
                difference.update(lang=lang, record=name)
                entry = next((entry for entry in entries if
                              difference == {key: value for key, value in entry.items() if key != 'reason'}), None)
                if entry:
                    entries.remove(entry)
                    unused.remove(entry)
                    explained.append(entry)
                else:
                    problems.append('Unexpected ' + json.dumps(difference, ensure_ascii=False))

        old_code = old.texts(lambda node: node.tag == 'pre' and node.attrs.get('id') == 'citation')
        new_code = new.texts(lambda node: node.tag == 'code' and node.attrs.get('data-pk') == 'bibtex-code')
        if [value.removesuffix('\n') for value in old_code] != [facts['bibtex'].removesuffix('\n')]:
            problems.append(f'{lang}: published BibTeX differs from facts.json')
        if [value.removesuffix('\n') for value in citations] != approved:
            problems.append(f'{lang}: README BibTeX differs from citation.bib')
        if [value.removesuffix('\n') for value in new_code] != approved:
            problems.append(f'{lang}: generated BibTeX differs from citation.bib')
        abstracts = [node for node in new.walk(new.document)
                     if node.attrs.get('id') == 'abstract']
        if len(abstracts) != 1 or [new.plain(node) for node in new.walk(abstracts[0])
                                   if node.tag == 'p'][:1] != [facts['abstract']]:
            problems.append(f'{lang}: English abstract differs from facts.json')
        if lang == 'en' and 'top' in b:
            top = b['top']
            titles = new.texts(lambda node: node.tag == 'h1')
            if len(titles) != 1 or facts['title'] not in titles[0]:
                problems.append('en: title differs from facts.json')
            to_match = iter(top.text)
            for author in facts['authors'].split(' and '):
                if not any(author == segment for segment in to_match):
                    problems.append(f'en: missing or out-of-order author {author}')
            for key in ['affiliation', 'venue']:
                if facts[key] not in top.text:
                    problems.append(f'en: {key} differs from facts.json')
            for key in ['doi_url', 'code_url']:
                if facts[key] not in [href for href, _ in top.links]:
                    problems.append(f'en: {key} differs from facts.json')

        exported[lang] = []
        for name, record in b.items():
            segments = list(record.text)
            entry = dict(selector=record.selector,
                         figure=int(name.split('[')[-1][:-1]) - 1 if '/figure[' in name else None,
                         excludeFigures=any(key.startswith(name + '/figure[') for key in b), segments=segments)
            if 'fallback' in record.mount_notice:
                segments.remove(record.mount_notice['fallback'])
                entry['mountNotice'] = record.mount_notice
            exported[lang].append(entry)

    problems.extend('Stale expected difference ' + json.dumps(entry, ensure_ascii=False) for entry in unused)
    return problems, explained, exported


def check(root=ROOT):
    checks = root / 'kit/site/checks'
    return compare(
        (checks / 'published-b740fe4.html.fixture').read_text(encoding='utf-8'),
        {lang: (root / path).read_text(encoding='utf-8')
         for lang, path in [('en', 'docs/index.html'), ('ko', 'docs/ko/index.html')]},
        json.loads((checks / 'facts.json').read_text(encoding='utf-8')),
        (root / 'README.md').read_text(encoding='utf-8'),
        json.loads((checks / 'content-diff-expected.json').read_text(encoding='utf-8')),
        (checks / 'citation.bib').read_text(encoding='utf-8'),
    )


def export_segments(path, exported):
    destination = path.parent.resolve() / path.name
    for candidate in (Path(os.path.abspath(path)), destination, destination.resolve()):
        if any(candidate.is_relative_to(ROOT / name) for name in ('docs', 'kit')):
            raise ValueError(f'Refusing --export in a protected path: {path}')

    with NamedTemporaryFile(mode='w', dir=destination.parent, encoding='utf-8', delete=False) as temp:
        try:
            json.dump(exported, temp, ensure_ascii=False, indent=2)
            temp.write('\n')
            temp.close()
            # Publish the completed file atomically, with an exclusive destination.
            os.link(temp.name, destination)
        finally:
            Path(temp.name).unlink(missing_ok=True)


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('--export', type=Path)
    args = cli.parse_args()
    try:
        problems, explained, exported = check()
        if problems:
            print('\n'.join(problems), file=sys.stderr)
            print('CONTENT-DIFF: FAIL', file=sys.stderr)
            return 1
        if args.export:
            export_segments(args.export, exported)
        for entry in explained:
            print(json.dumps(entry, ensure_ascii=False))
        print(f'CONTENT-DIFF: PASS ({len(explained)} explained)')
        return 0
    except (ValueError, OSError, KeyError) as error:
        print(f'CONTENT-DIFF: FAIL: {error}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
