import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { base } from '../build.mjs'
import { root } from '../vendor.mjs'

const mount = base + '/'
const script = await readFile(join(root, 'kit/paper-kit/src/site/lang.js'), 'utf8')

function run(url, { saved = {}, target = false, blocked = false, link = true } = {}) {
  const replacements = []
  const writes = []
  const origin = 'https://example.test'
  const location = Object.assign(new URL(url, origin), {
    replace(next) { replacements.push(next) },
  })
  const listeners = []
  const document = {
    addEventListener(type, fn) {
      assert.equal(type, 'DOMContentLoaded')
      fn()
    },
    querySelector(selector) {
      assert.equal(selector, '[data-pk="lang-link"]')
      if (!link) return null
      return {
        hreflang: location.pathname.startsWith(mount + 'ko/') ? 'en' : 'ko',
        hasAttribute(name) { return name === 'target' && target },
        addEventListener(type, fn) {
          assert.equal(type, 'click')
          listeners.push(fn)
        },
      }
    },
  }
  const localStorage = {
    getItem(key) {
      if (blocked) throw new Error('storage disabled')
      return saved[key] ?? null
    },
    setItem(key, value) {
      if (blocked) throw new Error('storage disabled')
      writes.push([key, value])
    },
  }
  vm.runInNewContext(script, { document, location, localStorage, URLSearchParams })
  return {
    replacements, writes,
    click(event = {}) {
      for (const listener of listeners) listener({
        button: 0,
        preventDefault() { assert.fail('The browser must follow the language link') },
        ...event,
      })
    },
  }
}

test('redirects explicit and saved preferences, including index URLs, without looping', () => {
  const ko = mount + 'ko/'
  for (const page of [mount, mount + 'index.html']) {
    assert.deepEqual(run(page + '?lang=ko&theme=dark#method').replacements, [ko + '?lang=ko&theme=dark#method'])
    assert.deepEqual(run(page + '?lang=en', { saved: { 'ws-lang': 'ko' } }).replacements, [])
    assert.deepEqual(run(page + '?lang=KO&keep=%E2%98%83#results', { saved: { 'ws-lang': 'ko' } }).replacements,
      [ko + '?lang=KO&keep=%E2%98%83#results'])
    assert.deepEqual(run(page, { saved: { 'ws-lang': 'invalid' } }).replacements, [])
    assert.deepEqual(run(page + '?lang=', { saved: { 'ws-lang': 'ko' } }).replacements, [ko + '?lang='])
  }
  for (const page of [ko, ko + 'index.html']) {
    const search = '?lang=en&theme=dark#method'
    const redirect = run(page + search, { saved: { 'ws-lang': 'ko' } }).replacements
    assert.deepEqual(redirect, [mount + search])
    assert.deepEqual(run(redirect[0], { saved: { 'ws-lang': 'ko' } }).replacements, [])
    assert.deepEqual(run(page, { saved: { 'ws-lang': 'en' } }).replacements, [])
    assert.deepEqual(run(page + '?lang=ko').replacements, [])
  }
  assert.deepEqual(run('/other/?lang=ko', { saved: { 'ws-lang': 'ko' }, link: false }).replacements, [])
})

test('preference saves only for unmodified primary clicks without a target', () => {
  for (const [page, lang] of [[mount, 'ko'], [mount + 'ko/', 'en']]) {
    const state = run(page)
    for (const event of [{ button: 1 }, { ctrlKey: true }, { altKey: true }, { metaKey: true },
      { shiftKey: true }, { defaultPrevented: true }]) state.click(event)
    assert.deepEqual(state.writes, [])
    state.click()
    assert.deepEqual(state.writes, [['ws-lang', lang]])
    const withTarget = run(page, { target: true })
    withTarget.click()
    assert.deepEqual(withTarget.writes, [])
  }
})

test('migrates valid legacy themes only when unset and tolerates denied storage', () => {
  for (const theme of ['light', 'dark']) {
    assert.deepEqual(run(mount, { saved: { 'ws-theme': theme } }).writes, [['paper-kit-theme', theme]])
    assert.deepEqual(run(mount, { saved: { 'ws-theme': theme, 'paper-kit-theme': '' } }).writes, [])
  }
  assert.deepEqual(run(mount, { saved: { 'ws-theme': 'sepia' } }).writes, [])
  const blocked = run(mount + '?lang=ko', { blocked: true })
  blocked.click()
  assert.deepEqual(blocked.writes, [])
  assert.deepEqual(blocked.replacements, [mount + 'ko/?lang=ko'])
})

test('both pages embed the same language script before the kit theme script', async () => {
  assert.match(script, new RegExp(`var BASE = '${mount}'`))
  for (const page of ['docs/index.html', 'docs/ko/index.html']) {
    const html = await readFile(join(root, page), 'utf8')
    const language = html.indexOf(script)
    const theme = html.indexOf("const requested = new URLSearchParams(location.search).get('theme')")
    assert.ok(language >= 0 && theme > language, page)
  }
})
