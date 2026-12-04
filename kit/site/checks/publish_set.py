"""Validate the GitHub Pages /docs tree with Jekyll disabled."""
import argparse
import re
import subprocess
import sys
from urllib.parse import unquote, urljoin, urlsplit

from content_diff import Element, Parser, ROOT

BASELINE = 'b740fe4'
BASE = '/pvhv/'
PRODUCTION_HOST = 'janghunn.github.io'
FONTS = {
    'Geist-Variable.woff2', 'GeistMono-Variable.woff2', 'SCDream4.otf', 'SCDream6.otf',
    'LICENSE-S-Core-Dream.txt', 'LICENSE-S-Core-Dream.png', 'OFL-Geist.txt', 'SHA256SUMS',
}
HTML = ('index.html', 'ko/index.html')
REQUIRED = {'.nojekyll', *HTML, *('fonts/' + name for name in FONTS)}
ASTRO = re.compile(r'_astro/[\w.-]+\.[A-Za-z0-9_-]+\.(?:js|css)', re.ASCII)
HOST = re.compile(r'assets/(?:img/[^/]+|js/demo\.js|js/demo/[^/]+|demo/.+)')
CSS_URL = re.compile(r"""\burl\(\s*(?:['"]([^'"]+)['"]|([^\s)]+))\s*\)""")
JS_IMPORT = re.compile(
    r"""(?:\b(?:import|export)\b\s*[^;'"\n]*?\bfrom\s*|\bimport\s*\(\s*|\bimport\s*)['"]([^'"]+)['"]"""
)


def git(*args, root=ROOT):
    return subprocess.run(['git', '--no-optional-locks', '-C', str(root), *args],
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=True).stdout


def tree(commit, root=ROOT):
    entries = {}
    for record in git('ls-tree', '-rz', commit, '--', 'docs', root=root).split(b'\0'):
        if record:
            metadata, path = record.split(b'\t', 1)
            mode, kind, blob = metadata.decode().split()
            entries[path.decode().removeprefix('docs/')] = (mode, kind, blob)
    return entries


def blob(entry, root=ROOT):
    return git('cat-file', 'blob', entry[2], root=root)


def css_urls(text):
    return (quoted or plain for quoted, plain in CSS_URL.findall(text))


def html_urls(source):
    def visit(element):
        for attr in ['src', 'href', 'poster', 'data-src']:
            if value := element.attrs.get(attr):
                yield value
        if element.tag == 'meta' and element.attrs.get('property') in (
            'og:url', 'og:image', 'og:image:url', 'og:image:secure_url',
        ):
            if value := element.attrs.get('content'):
                yield value
        if value := element.attrs.get('srcset'):
            for candidate in value.split(','):
                if tokens := candidate.split():
                    yield tokens[0]
        if value := element.attrs.get('style'):
            yield from css_urls(value)
        if element.tag == 'style':
            yield from css_urls(''.join(child for child in element.children if isinstance(child, str)))
        for child in element.children:
            if isinstance(child, Element):
                yield from visit(child)

    yield from visit(Parser(source).document)


def local_target(url, source):
    page = BASE + (source.removesuffix('index.html') if source in HTML else source)
    parsed = urlsplit(urljoin(f'https://{PRODUCTION_HOST}{page}', url))
    if parsed.scheme != 'https' or parsed.hostname != PRODUCTION_HOST or parsed.port not in (None, 443):
        return None
    path = unquote(parsed.path, errors='strict')
    if (not path.startswith(BASE) or '//' in path or '\\' in path or '\0' in path
            or any(part in {'.', '..', '.git', '_dev'} for part in path.split('/'))):
        raise ValueError('Local URL outside the published tree: ' + url)
    path = path.removeprefix(BASE)
    if not path or path.endswith('/'):
        path += 'index.html'
    return path


def validate(entries, baseline, read_blob):
    problems = []
    host = {name: entry for name, entry in baseline.items() if HOST.fullmatch(name)}
    for name, entry in entries.items():
        if (name not in REQUIRED and name not in host and not ASTRO.fullmatch(name)
                or any(part in {'.git', '_dev'} for part in name.split('/'))):
            problems.append('Unexpected published path: docs/' + name)
        if entry[:2] != ('100644', 'blob'):
            problems.append('Expected regular published file: docs/' + name)
    for name in sorted(REQUIRED.difference(entries)):
        problems.append('Missing published file: docs/' + name)
    if not any(ASTRO.fullmatch(name) for name in entries):
        problems.append('Missing published _astro files')
    for name, entry in sorted(host.items()):
        if entries.get(name) != entry:
            problems.append('Missing or changed host asset: docs/' + name)
    if problems:
        return problems
    if read_blob(entries['.nojekyll']):
        problems.append('docs/.nojekyll must be empty')
    for name in entries:
        if name not in HTML and not ASTRO.fullmatch(name):
            continue
        content = read_blob(entries[name]).decode('utf-8')
        if '_dev' in content:
            problems.append('Development reference in docs/' + name)
        if name in HTML:
            urls = html_urls(content)
        elif name.endswith('.js'):
            urls = JS_IMPORT.findall(content)
        else:
            urls = css_urls(content)
        for url in urls:
            try:
                target = local_target(url, name)
                if target is not None and target not in entries:
                    problems.append(f'docs/{name}: missing URL target {url!r}')
            except ValueError as error:
                problems.append(f'docs/{name}: {error}')
    return problems


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--rev', default='HEAD')
    args = parser.parse_args()
    try:
        commit = git('rev-parse', '--verify', '--end-of-options', args.rev + '^{commit}').decode().strip()
        if git('status', '--porcelain', '--untracked-files=all', '--', 'docs'):
            print('PUBLISH-SET: warning: dirty docs/; checking committed blobs', file=sys.stderr)
        entries = tree(commit)
        problems = validate(entries, tree(BASELINE), blob)
        if problems:
            for problem in problems:
                print(problem, file=sys.stderr)
            print('PUBLISH-SET: FAIL', file=sys.stderr)
            return 1
        print(f'PUBLISH-SET: PASS ({len(entries)} files, {commit})')
        return 0
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        detail = error.stderr.decode().strip() if isinstance(error, subprocess.CalledProcessError) else str(error)
        print('PUBLISH-SET: FAIL: ' + detail, file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
