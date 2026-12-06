import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { base } from '../build.mjs'
import { root } from '../vendor.mjs'

const mount = base + '/'
const script = await readFile(join(root, 'kit/paper-kit/src/site/lang.js'), 'utf8')
const redirectKey = 'pk-lang-redirect'

function run(url, { saved = {}, session = new Map(), entryKey = 'entry-1', historyLength = 3, afterRead, target = false,
  blocked = false, sessionBlocked = blocked, link = true } = {}) {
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
      const value = saved[key] ?? null
      afterRead?.(key)
      return value
    },
    setItem(key, value) {
      if (blocked) throw new Error('storage disabled')
      writes.push([key, value])
      saved[key] = value
    },
  }
  const sessionStorage = {
    getItem(key) {
      if (sessionBlocked) throw new Error('session storage disabled')
      return session.get(key) ?? null
    },
    setItem(key, value) {
      if (sessionBlocked) throw new Error('session storage disabled')
      session.set(key, value)
    },
    removeItem(key) {
      if (sessionBlocked) throw new Error('session storage disabled')
      session.delete(key)
    },
  }
  // Back followed by a push can leave the total history length unchanged.
  const context = { document, location, localStorage, sessionStorage, history: { length: historyLength }, URLSearchParams }
  if (entryKey !== null) context.navigation = { currentEntry: { key: entryKey } }
  vm.runInNewContext(script, context)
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
    const session = new Map([[redirectKey, JSON.stringify({ to: ko, key: 'entry-1' })]])
    assert.deepEqual(run(page + '?lang=ko&theme=dark#method', { session }).replacements,
      [ko + '?lang=ko&theme=dark#method'])
    assert.equal(session.has(redirectKey), false)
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

for (const entryKey of ['replace-entry', null]) {
  for (const saveBeforeReplace of [true, false]) {
    const order = saveBeforeReplace ? 'before the replacement starts' : 'after the replacement starts'
    const binding = entryKey ? 'a navigation entry key' : 'the history length'
    test(`English saved ${order} wins on arrival with ${binding}`, () => {
      const suffix = '?lang=invalid&keep=%E2%98%83#results'
      const korean = mount + 'ko/' + suffix
      const english = mount + suffix
      const saved = { 'ws-lang': 'ko' }
      const session = new Map()
      const historyLength = 9
      const visit = { saved, session, entryKey, historyLength }
      const saveEnglish = () => run(mount + 'ko/', { saved }).click()
      const entry = run(english, { ...visit, afterRead(key) {
        if (saveBeforeReplace && key === 'ws-lang') saveEnglish()
      } })
      assert.deepEqual(entry.replacements, [korean])
      const marker = entryKey ? { to: korean, key: entryKey } : { to: korean, length: historyLength }
      assert.deepEqual(JSON.parse(session.get(redirectKey)), marker)
      assert.equal(saved['ws-lang'], saveBeforeReplace ? 'en' : 'ko')
      if (!saveBeforeReplace) saveEnglish()

      assert.deepEqual(run(korean, visit).replacements, [english])
      assert.equal(session.has(redirectKey), false)
      assert.deepEqual(run(english, visit).replacements, [])
      assert.deepEqual(run(korean, visit).replacements, [])
    })
  }
}

test('Korean arrivals discard markers for other navigations and respect explicit language pins', () => {
  const korean = mount + 'ko/'
  const saved = { 'ws-lang': 'en' }
  for (const [page, value] of [
    [korean + '?keep=1#method', JSON.stringify({ to: korean, key: 'entry-1' })],
    [korean + '?lang=ko', JSON.stringify({ to: korean + '?lang=ko', key: 'entry-1' })],
    [korean, '{'],
    [korean, ''],
    [korean, 'null'],
    [korean, JSON.stringify({ to: korean, key: 1 })],
    [korean, JSON.stringify({ to: korean, length: 3 })],
  ]) {
    const session = new Map([[redirectKey, value]])
    assert.deepEqual(run(page, { saved, session }).replacements, [], value)
    assert.equal(session.has(redirectKey), false)
  }
})

test('a new navigation entry stays Korean after a cancelled redirect', () => {
  const korean = mount + 'ko/'
  for (const entryKey of ['typed-after-back', 'clicked-link', 'new-tab-with-copied-session']) {
    const saved = { 'ws-lang': 'ko' }
    const session = new Map()
    assert.deepEqual(run(mount, { saved, session }).replacements, [korean])
    assert.equal(session.has(redirectKey), true)
    saved['ws-lang'] = 'en'
    assert.deepEqual(run(korean, { saved, session, entryKey }).replacements, [], entryKey)
    assert.equal(session.has(redirectKey), false)
  }
})

test('the history length binds the redirect when the Navigation API provides no key', () => {
  const korean = mount + 'ko/'
  const saved = { 'ws-lang': 'en' }
  const entryKey = ''
  const session = new Map([[redirectKey, JSON.stringify({ to: korean, length: 3 })]])
  assert.deepEqual(run(korean, { saved, session, entryKey }).replacements, [mount])
  assert.equal(session.has(redirectKey), false)
})

test('Korean arrivals discard redirect markers that do not match their URL or binding', () => {
  const korean = mount + 'ko/'
  const saved = { 'ws-lang': 'en' }
  const cases = [
    [null, { to: korean, key: 'entry-1' }],
    ['entry-1', { to: korean, length: 3 }],
    [null, { to: korean, key: 'entry-1', length: 3 }],
    ['entry-1', { to: korean, key: 'entry-1', length: 3 }],
    [null, { to: korean, length: 2 }],
    [null, { to: korean, length: '3' }],
    [null, { to: korean + '?theme=dark#method', length: 3 }],
  ]
  for (const [entryKey, marker] of cases) {
    const session = new Map([[redirectKey, JSON.stringify(marker)]])
    assert.deepEqual(run(korean, { saved, session, entryKey }).replacements, [], JSON.stringify(marker))
    assert.equal(session.has(redirectKey), false)
  }
})

test('storage errors preserve direct visits and explicit language changes', () => {
  const saved = { 'ws-lang': 'ko' }
  const session = new Map()
  const korean = mount + 'ko/'
  assert.deepEqual(run(mount, { saved, session, sessionBlocked: true }).replacements, [korean])
  assert.equal(session.has(redirectKey), false)
  saved['ws-lang'] = 'en'
  session.set(redirectKey, JSON.stringify({ to: korean, key: 'entry-1' }))
  assert.deepEqual(run(korean, { saved, session, sessionBlocked: true }).replacements, [])
  assert.deepEqual(run(korean + '?lang=en', { saved, sessionBlocked: true }).replacements, [mount + '?lang=en'])
  assert.deepEqual(run(mount, { saved: { 'ws-lang': 'ko' }, blocked: true }).replacements, [])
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
