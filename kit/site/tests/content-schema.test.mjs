import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { parse, transform } from '@astrojs/compiler'
import { experimental_AstroContainer as AstroContainer } from 'astro/container'
import { createServer, transformWithEsbuild } from 'vite'
import { root } from '../vendor.mjs'

const kit = join(root, 'kit/paper-kit')
const href = 'https://example.test/paper'
const paper = {
  title: 'Paper', description: 'Description', venue: 'Venue',
  authors: [{ id: 'author', name: 'Author' }], affiliation: { name: 'Affiliation' },
  links: [{ href, label: 'Paper' }], bibtex: '@article{paper}',
  takeaway: { id: 'takeaway', label: 'Takeaway', text: `An <i>italic</i> H<sub>s</sub> and <a href="${href}">link</a>.` },
  sections: [{ kind: 'bibtex', id: 'bibtex', title: 'BibTeX' }],
}
const korean = {
  ...paper, takeaway: { ...paper.takeaway, label: '요약', text: `<a href="${href}">논문</a> &amp; 요약` },
}

test('the paper schema validates rich takeaways and PaperHero renders their markup', async t => {
  // Use the installed compiler without starting Vite's HTTP or WebSocket servers.
  const vite = await createServer({
    root: kit,
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    define: { __PAPER_KIT_PUBLIC_DIR__: JSON.stringify(kit) },
    plugins: [{
      name: 'compile-hero-fixture',
      async transform(source, id) {
        if (!id.endsWith('.astro')) return
        const { code } = await transform(source, {
          filename: id, internalURL: 'astro/compiler-runtime', resolvePath: specifier => specifier,
        })
        // The container assertion only needs the compiled markup.
        return transformWithEsbuild(code.replace(/^import "[^"\n]+\?astro&type=style[^"\n]*";$/gm, ''),
          id, { loader: 'ts' })
      },
    }],
  })
  t.after(() => vite.close())
  const { parsePair, paperIdConflict } = await vite.ssrLoadModule('/src/lib/content.ts')
  const withTakeaway = takeaway => ({ ...paper, takeaway })
  assert.throws(() => parsePair('paper', withTakeaway({ id: 'takeaway', text: 'Text' }), korean), /takeaway\.label/)
  for (const text of ['', '<i>Unclosed', '<img src="bad">', '<a href="javascript:alert(1)">bad</a>', 'x'.repeat(4001)]) {
    assert.throws(() => parsePair('paper', withTakeaway({ ...paper.takeaway, text }), korean),
      /takeaway\.text: Expected 1–4000 characters of valid rich text/)
  }
  assert.throws(() => parsePair('paper', paper, {
    ...korean, takeaway: { ...korean.takeaway, text: korean.takeaway.text.replace(href, href + '-other') },
  }), /language parity at takeaway\.text/)
  const duplicate = { ...paper, sections: [{ ...paper.sections[0], id: 'takeaway-label' }] }
  assert.throws(() => parsePair('paper', duplicate, korean), /conflicts with the generated takeaway label ID/)
  assert.match(paperIdConflict(paper, 'takeaway-label'), /mainId.*conflicts with the generated takeaway label ID/)
  const { en, ko } = parsePair('paper', paper, korean)
  assert.equal(ko.takeaway.label, '요약')
  const { default: Hero } = await vite.ssrLoadModule('/src/components/project/PaperHero.astro')
  const container = await AstroContainer.create()
  const html = await container.renderToString(Hero, { props: { paper: en } })
  const { ast } = await parse(html)
  const attr = (node, name) => node.attributes.find(attribute => attribute.name === name)?.value
  const hero = ast.children.find(node => node.name === 'section')
  const children = hero.children.filter(node => node.type === 'element')
  const takeaway = children[children.findIndex(node => node.name === 'h1') + 1]
  assert.equal(takeaway.name, 'section')
  assert.equal(attr(takeaway, 'id'), 'takeaway')
  const [label, paragraph] = takeaway.children.filter(node => node.type === 'element')
  assert.equal(label.name, 'h2')
  assert.equal(label.children[0].value, 'Takeaway')
  assert.equal(attr(label, 'id'), 'takeaway-label')
  assert.equal(attr(takeaway, 'aria-labelledby'), attr(label, 'id'))
  assert.equal(paragraph.name, 'p')
  const spans = paragraph.children.filter(node => node.type === 'element')
  assert.deepEqual(spans.map(node => [node.name, node.children[0].value]), [['i', 'italic'], ['sub', 's'], ['a', 'link']])
  assert.equal(attr(spans[2], 'href'), href)
})

test('both project takeaways retain their baseline text bytes', async () => {
  // SHA-256 of the UTF-8 takeaway strings at c34e93d.
  const baseline = {
    en: '30cce108cb9c30fc71587b22b90bbbbd3198007dc96a8ddeceaf0bd0338e3ace',
    ko: '0ede50434f0608b6ea3a9f84817abf0864c0a43dab07e404bfc473b1f0211d74',
  }
  for (const [lang, digest] of Object.entries(baseline)) {
    const project = JSON.parse(await readFile(join(kit, `content/project.${lang}.json`), 'utf8'))
    assert.equal(createHash('sha256').update(project.takeaway.text).digest('hex'), digest, lang)
  }
})
