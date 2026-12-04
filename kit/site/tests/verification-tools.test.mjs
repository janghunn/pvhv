import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, open, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import * as browser from '../tools/browser_check.mjs'
import {
  capture, loopback, outputArgument, readRenderedText, renderedProblems, reserveOutputDirectory, temporaryDirectory,
  withChrome, withEvidenceDirectory, withPages,
} from '../tools/browser_check.mjs'
import { compare, readRun } from '../tools/lighthouse.mjs'
import { staticResponse } from '../tools/serve.mjs'
import { root } from '../vendor.mjs'

test('preview serves only the supplied publish set at /pvhv/', async () => {
  const assets = new Map(await Promise.all([
    'index.html', 'ko/index.html', 'fonts/Geist-Variable.woff2', 'assets/demo/manifest.json',
    'assets/demo/blocks/geometry.bin',
  ].map(async name => [name, await readFile(join(root, 'docs', name))])))
  const request = (url, method = 'GET') => staticResponse(assets, { method, url })
  assert.match(request('/pvhv/?theme=dark').body.toString(), /<html lang="en"/)
  assert.match(request('/pvhv/ko/').body.toString(), /<html lang="ko"/)
  const head = request('/pvhv/ko/index.html', 'HEAD')
  assert.equal(head.status, 200)
  assert.ok(head.headers['Content-Length'] > 0)
  assert.equal(head.body, undefined)
  assert.equal(request('/pvhv/fonts/Geist-Variable.woff2').headers['Content-Type'], 'font/woff2')
  assert.equal(request('/pvhv/assets/demo/manifest.json').headers['Content-Type'], 'application/json')
  assert.equal(request('/pvhv/assets/demo/blocks/geometry.bin').headers['Content-Type'], 'application/octet-stream')
  assert.equal(request('/favicon.ico').status, 204)
  assert.equal(request('/pvhv/', 'POST').status, 405)
  for (const url of ['/pvhv/%FF', '/pvhv/%00', '/pvhv/%5c']) assert.equal(request(url).status, 400, url)
  for (const url of ['/', '/pvhv', '/pvhv/_dev/check_static.py', '/pvhv/kit/VENDOR.json',
    '/pvhv/fonts/..%2fkit/VENDOR.json', '/pvhv/docs/index.html', '/pvhv/assets/' + 'x'.repeat(4096)]) {
    assert.equal(request(url).status, 404, url)
  }
})

test('browser auditing rejects external network locations and malformed URLs', () => {
  for (const url of ['http://127.0.0.1:123/pvhv/', 'ws://127.0.0.1:123/', 'data:,a', 'blob:http://127.0.0.1/a']) {
    assert.ok(loopback(url), url)
  }
  for (const url of ['https://127.0.0.1.example.com/', 'blob:https://example.com/a', 'file://127.0.0.1/a', 'invalid']) {
    assert.equal(loopback(url), false, url)
  }
})

const nonzeroTextRect = { left: 0, top: 0, right: 20, bottom: 10, width: 20, height: 10 }

function textElement(tagName, ...children) {
  const element = {
    tagName,
    nodeType: 1,
    childNodes: children.map(child => typeof child === 'string' ? { nodeType: 3, data: child } : child),
    style: { display: tagName === 'SPAN' ? 'inline' : 'block', color: 'rgb(1, 2, 3)', clip: 'auto',
      clipPath: 'none', overflowX: 'visible', overflowY: 'visible' },
    matches(selector) { return selector.split(', ').includes(this.tagName.toLowerCase()) },
    getClientRects() { return [nonzeroTextRect] },
    getBoundingClientRect() { return this.box ?? nonzeroTextRect },
    clientLeft: 0,
    clientTop: 0,
    get clientWidth() { return this.getBoundingClientRect().width },
    get clientHeight() { return this.getBoundingClientRect().height },
    checkVisibility(options) {
      assert.equal(options.opacityProperty, true)
      assert.equal(options.visibilityProperty, true)
      assert.equal(options.contentVisibilityAuto, true)
      return !this.hiddenText
    },
  }
  for (const child of element.childNodes) child.parentElement = element
  return element
}

function auditRendered(records, selectors, fallbackText = '') {
  const document = {
    querySelectorAll: selector => selectors[selector],
    createRange() {
      let node
      return {
        selectNodeContents(text) { node = text },
        getClientRects() { return node.rects ?? [nonzeroTextRect] },
      }
    },
  }
  return Array.from(vm.runInNewContext(`(${renderedProblems})(records, ${readRenderedText}, fallbackText)`, {
    document, records, fallbackText, getComputedStyle: node => node.style,
  }))
}

test('rendered audit checks each figure in place and preserves the pre-mount notice', () => {
  const records = [
    { selector: '#results', figure: null, excludeFigures: true, segments: ['Results', 'Intro'] },
    { selector: '#results figure', figure: 0, segments: ['Bistro credit'] },
    { selector: '#results figure', figure: 1, segments: ['Bistro credit'] },
    { selector: '#demo', figure: null, segments: ['Demo note'], mountNotice: { fallback: 'Needs WebGL2' } },
  ]
  const first = textElement('FIGURE', 'Bistro credit')
  const second = textElement('FIGURE', 'Bistro credit')
  const results = textElement('SECTION', textElement('H2', 'Results'), textElement('P', 'Intro'), first, second)
  const demo = textElement('SECTION', 'Demo note')
  const selectors = { '#results': [results], '#results figure': [first, second], '#demo': [demo] }
  assert.deepEqual(auditRendered(records, selectors, 'Needs WebGL2'), [])
  first.childNodes[0].data = 'Caption only'
  assert.deepEqual(auditRendered(records, selectors), [
    '#results figure: missing rendered segment "Bistro credit"',
    '#demo: missing rendered mount notice "Needs WebGL2"',
  ])
})

test('rendered audit requires the visible pending notice when the author configures it', () => {
  const fallback = 'Needs WebGL2'
  const pending = 'The interactive demo loads when you scroll here.'
  const records = [{ selector: '#demo', segments: ['Demo note'], mountNotice: { fallback, pending } }]
  const selectors = { '#demo': [textElement('SECTION', 'Demo note')] }
  assert.deepEqual(auditRendered(records, selectors, pending), [])
  for (const captured of [fallback, '', pending + ' Another sentence.']) {
    assert.deepEqual(auditRendered(records, selectors, captured),
      ['#demo: missing rendered mount notice "The interactive demo loads when you scroll here."'])
  }
  delete records[0].mountNotice.pending
  assert.deepEqual(auditRendered(records, selectors, fallback), [])
  assert.ok(auditRendered(records, selectors).length)
})

test('browser records the pending notice after inline startup and before the mount replaces it', () => {
  const placeholder = { text: 'Static fallback' }
  let slot = placeholder
  let onReady
  const document = {
    readyState: 'loading',
    addEventListener(type, listener) {
      assert.equal(type, 'readystatechange')
      onReady = listener
    },
    querySelector(selector) {
      assert.equal(selector, '#demo-root > .slot-box')
      return slot
    },
  }
  const window = {}
  const records = []
  vm.runInNewContext(`(${browser.installRenderedAudit})(node => node.text, audit)`, {
    document, window, audit(actual, readText, notice) {
      assert.equal(actual, records)
      return notice
    },
  })
  onReady()
  assert.equal(window.__pvhvAuditContent(records), '')
  placeholder.text = 'The interactive demo loads when you scroll here.'
  document.readyState = 'interactive'
  onReady()
  slot = null
  document.readyState = 'complete'
  onReady()
  assert.equal(window.__pvhvAuditContent(records), placeholder.text)
})

test('browser scrolls the lazy mount before waiting for the initialized demo', async () => {
  let scrolled = false
  let checked = false
  const demo = {
    scrollIntoView(options) {
      assert.equal(options.behavior, 'instant')
      scrolled = true
    },
    querySelector(selector) {
      if (selector === '.slot-box') return null
      if (selector === '.pvhv-demo') return scrolled ? {} : null
      assert.equal(selector, '.pvhv-demo-fallback[role="status"]')
      checked = true
      return { innerText: 'EXT_color_buffer_float, which this browser does not provide.' }
    },
  }
  const page = {
    signal: new AbortController().signal,
    evaluate: fn => vm.runInNewContext(`(${fn})()`, {
      document: { querySelector(selector) {
        if (selector === '#demo-root') return demo
        assert.ok(scrolled, 'mount readiness was polled before scrolling')
        assert.equal(selector, '#demo-root .pvhv-demo-fallback')
        return {}
      } },
      window: {},
    }),
  }
  await browser.demoCheck(page, 'en', true, false)
  assert.equal(checked, true)
})

test('rendered audit rejects transparent and zero-area text in inline descendants', () => {
  const link = textElement('SPAN', 'use')
  link.style.color = 'rgb(1, 2, 0)'
  const paragraph = textElement('P', 'PVHVs ', link, ' peeling.')
  const records = [{ selector: '#paper', segments: ['PVHVs use peeling.'] }]
  const audit = () => auditRendered(records, { '#paper': [paragraph] })
  assert.deepEqual(audit(), [])
  const cases = [
    ['zero opacity / hidden visibility / skipped content', () => { link.hiddenText = true }],
    ['transparent RGB', () => { link.style.color = 'rgba(1, 2, 3, 0)' }],
    ['transparent modern color', () => { link.style.color = 'oklch(0.5 0.1 200 / 0%)' }],
    ['transparent text fill', () => { link.style.webkitTextFillColor = 'rgba(0, 0, 0, 0)' }],
    ['zero-size text range', () => { link.childNodes[0].rects = [{ ...nonzeroTextRect, right: 0, width: 0 }] }],
    ['zero-area clip path', () => { link.style.clipPath = 'inset(50%)' }],
    ['zero-area ancestor clip', () => { paragraph.style.clip = 'rect(0px, 0px, 0px, 0px)' }],
    ['zero-width overflow clipping', () => {
      link.style.overflowX = 'hidden'
      link.box = { ...nonzeroTextRect, right: 0, width: 0 }
    }],
  ]
  const visible = { ...link.style }
  for (const [label, hide] of cases) {
    hide()
    assert.deepEqual(audit(), ['#paper: missing rendered segment "PVHVs use peeling."'], label)
    Object.assign(link, { style: { ...visible }, hiddenText: false, box: undefined })
    paragraph.style.clip = 'auto'
    delete link.childNodes[0].rects
  }
})

test('rendered audit rejects a three-line paragraph with only the first line visible', () => {
  const segment = 'A sentence that occupies three lines.'
  const paragraph = textElement('P', segment)
  paragraph.style.overflowY = 'hidden'
  paragraph.childNodes[0].rects = [0, 10, 20].map(top => ({ ...nonzeroTextRect, top, bottom: top + 10 }))
  const records = [{ selector: '#paper', segments: [segment] }]
  assert.deepEqual(auditRendered(records, { '#paper': [paragraph] }),
    [`#paper: missing rendered segment ${JSON.stringify(segment)}`])
})

test('rendered audit accepts a fully visible paragraph, rounding and empty line boxes', () => {
  const segment = 'A sentence that occupies three lines.'
  const paragraph = textElement('P', segment)
  paragraph.style.overflowY = 'hidden'
  paragraph.box = { ...nonzeroTextRect, top: 0.25, bottom: 29.25, height: 29 }
  paragraph.childNodes[0].rects = [
    ...[0, 10, 20].map(top => ({ ...nonzeroTextRect, top, bottom: top + 10 })),
    { ...nonzeroTextRect, top: 40, bottom: 50, right: 0, width: 0 },
  ]
  const records = [{ selector: '#paper', segments: [segment] }]
  assert.deepEqual(auditRendered(records, { '#paper': [paragraph] }), [])
  paragraph.box = { ...paragraph.box, bottom: 28.25, height: 28 }
  assert.deepEqual(auditRendered(records, { '#paper': [paragraph] }),
    [`#paper: missing rendered segment ${JSON.stringify(segment)}`])
})

test('rendered audit clips text within a horizontal scroller and leaves its caption outside', () => {
  const scrolled = textElement('P', 'Inside the scroller')
  const frame = textElement('DIV', scrolled)
  frame.style.overflowX = 'auto'
  const caption = textElement('FIGCAPTION', 'Outside the scroller')
  caption.childNodes[0].rects = [{ ...nonzeroTextRect, left: 40, right: 60 }]
  const figure = textElement('FIGURE', frame, caption)
  const records = [{ selector: '#figure', segments: ['Inside the scroller', 'Outside the scroller'] }]
  assert.deepEqual(auditRendered(records, { '#figure': [figure] }), [])
  scrolled.childNodes[0].rects = [{ ...nonzeroTextRect, left: -4, right: 16 }]
  assert.deepEqual(auditRendered(records, { '#figure': [figure] }),
    ['#figure: missing rendered segment "Inside the scroller"'])
})

test('rendered audit checks expected BibTeX lines against their pre scrollport', () => {
  const citation = textElement('CODE', 'First line', textElement('SPAN', 'Second line'))
  citation.childNodes[1].childNodes[0].rects = [{ ...nonzeroTextRect, top: 10, bottom: 20 }]
  const pre = textElement('PRE', citation)
  pre.style.overflowY = 'auto'
  pre.box = { ...nonzeroTextRect, bottom: 20, height: 20 }
  const section = textElement('SECTION', textElement('H2', 'BibTeX'), pre)
  const records = [{ selector: '#bibtex', segments: ['BibTeX', 'Second line'] }]
  assert.deepEqual(auditRendered(records, { '#bibtex': [section] }), [])
  pre.box = { ...nonzeroTextRect }
  assert.deepEqual(auditRendered(records, { '#bibtex': [section] }),
    ['#bibtex: missing rendered segment "Second line"'])
  records[0].segments = ['BibTeX']
  assert.deepEqual(auditRendered(records, { '#bibtex': [section] }), [])
})

test('evidence outputs refuse protected descendants in this and another checkout, including symlink aliases', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'pvhv-evidence-test-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const checkout = join(temp, 'another')
  await mkdir(join(checkout, '.git'), { recursive: true })
  await mkdir(join(checkout, 'docs'))
  const alias = join(temp, 'alias')
  await symlink(join(checkout, 'docs'), alias)
  for (const [tool, flag] of [['browser_check', '--shots'], ['lighthouse', '--out']]) {
    for (const protectedPath of [join(root, 'docs'), join(root, 'kit/paper-kit'), join(checkout, 'docs'),
      join(checkout, 'kit/paper-kit'), alias]) {
      for (const output of [protectedPath, join(protectedPath, 'missing', 'evidence')]) {
        await assert.rejects(outputArgument([flag, output], flag, tool), /protected path/)
      }
    }
    const output = join(alias, 'missing', 'evidence')
    const logPath = join(temp, tool + '.log')
    const log = await open(logPath, 'w')
    try {
      const run = spawnSync(process.execPath, [`kit/site/tools/${tool}.mjs`, flag, output],
        { cwd: root, stdio: ['ignore', log.fd, log.fd] })
      assert.equal(run.status, 1, run.error?.message)
    } finally {
      await log.close()
    }
    assert.match(await readFile(logPath, 'utf8'), new RegExp(`Refusing ${flag} output in a protected path`))
    const allowed = join(checkout, 'docs-evidence')
    assert.equal(await outputArgument([flag, allowed], flag, tool), await realpath(checkout) + '/docs-evidence')
    await assert.rejects(outputArgument([flag, ''], flag, tool), /Usage:/)
  }
})

test('temporary profiles use the real temp root and only one run can reserve a destination', async t => {
  const folder = await temporaryDirectory('pvhv-verification-test-')
  t.after(() => rm(folder, { recursive: true, force: true }))
  assert.equal(dirname(folder), await realpath(tmpdir()))
  const destination = join(folder, 'reports', 'run-1')
  const attempts = await Promise.allSettled([reserveOutputDirectory(destination), reserveOutputDirectory(destination)])
  assert.equal(attempts.filter(attempt => attempt.status === 'fulfilled').length, 1)
  assert.equal(attempts.find(attempt => attempt.status === 'rejected').reason.code, 'EEXIST')
})

test('an unsuccessful evidence run removes its partial files and can retry the same destination', async t => {
  const parent = await temporaryDirectory('pvhv-evidence-retry-')
  t.after(() => rm(parent, { recursive: true, force: true }))
  const folder = join(parent, 'results')
  const file = join(folder, 'capture.png')
  await assert.rejects(withEvidenceDirectory(folder, async () => {
    await writeFile(file, 'partial')
    throw new Error('capture failed')
  }), /capture failed/)
  await assert.rejects(realpath(folder), { code: 'ENOENT' })
  await withEvidenceDirectory(folder, () => writeFile(file, 'complete'))
  await assert.rejects(withEvidenceDirectory(folder, () => assert.fail('ran without reservation')), { code: 'EEXIST' })
  assert.equal(await readFile(file, 'utf8'), 'complete')
})

test('Chrome launch disables GPU rasterization and retains SwiftShader', async t => {
  const folder = await temporaryDirectory('pvhv-chrome-args-')
  t.after(() => rm(folder, { recursive: true, force: true }))
  const chrome = join(folder, 'chrome')
  await writeFile(chrome, '#!/bin/sh\nprintf "%s\\n" "$@" >&2\nexit 1\n', { mode: 0o700 })
  await assert.rejects(withChrome(chrome, new AbortController().signal, () => assert.fail('opened DevTools'),
    ['--use-angle=swiftshader']), error => {
    assert.match(error.message, /^Chrome exited before DevTools started:/)
    assert.match(error.message, /^--disable-gpu-rasterization$/m)
    assert.match(error.message, /^--use-angle=swiftshader$/m)
    return true
  })
})

test('browser cleanup preserves the audit error and surfaces a cleanup-only failure', async () => {
  const auditError = new Error('Chrome DevTools disconnected')
  const cleanupError = new Error('DevTools timed out: Target.disposeBrowserContext')
  const calls = []
  const cdp = {
    signal: new AbortController().signal,
    listeners: new Set(),
    async send(method, params) {
      calls.push([method, params])
      if (method === 'Target.createBrowserContext') return { browserContextId: 'test-context' }
      assert.equal(method, 'Target.disposeBrowserContext')
      throw cleanupError
    },
  }
  await assert.rejects(withPages(cdp, () => { throw auditError }), error => error === auditError)
  await assert.rejects(withPages(cdp, () => {}), error => error === cleanupError)
  assert.deepEqual(calls, Array.from({ length: 2 }, () => [
    ['Target.createBrowserContext', undefined],
    ['Target.disposeBrowserContext', { browserContextId: 'test-context' }],
  ]).flat())
})

const captureWidth = 8
const captureHeight = 11
const tileHeight = 4

function capturePage(png, {
  decodeError, results = [1, 2], positioned = [], height = captureHeight, viewport = tileHeight,
  captureError, restoreError, scrollLimit = Infinity,
} = {}) {
  let y = tileHeight
  let frames = 0
  let captures = 0
  const events = []
  const location = Object.freeze({ hash: '#results' })
  const rect = index => {
    const start = index * tileHeight
    const end = start < height ? Math.min(start + tileHeight, height) : start + tileHeight
    return { left: 1, right: 7, top: start - y, bottom: end - y, width: 6, height: end - start }
  }
  const images = ['teaser', 'first result', 'second result'].map((name, index) => ({
    getBoundingClientRect: () => rect(index),
    async decode() {
      events.push(['decode', name, y, frames])
      if (index === 1 && decodeError) throw decodeError
    },
  }))
  const document = {
    documentElement: { scrollHeight: height },
    images,
    querySelectorAll(selector) {
      if (selector === '*') return positioned.map(element => ({
        id: '', classList: [], localName: 'div', ...element,
        checkVisibility: () => element.visible !== false,
        matches: () => element.screenReaderOnly === true,
      }))
      assert.equal(selector, '#results img')
      return results.map(index => ({ getBoundingClientRect: () => rect(index) }))
    },
  }
  const page = {
    evaluate(fn, ...args) {
      return vm.runInNewContext(`(${fn.toString()})(...args)`, {
        args, CSS: { escape: name => name }, getComputedStyle: element => ({ position: element.position }),
        document, location, innerHeight: viewport, innerWidth: captureWidth,
        window: { get scrollY() { return y } },
        get scrollY() { return y },
        scrollTo({ top, left, behavior }) {
          assert.equal(behavior, 'instant')
          assert.equal(left, 0)
          if (restoreError && top === 0 && captures) throw restoreError
          y = Math.min(top, Math.max(0, height - viewport), scrollLimit)
          frames = 0
          events.push(['scroll', top, y])
        },
        requestAnimationFrame(callback) {
          frames++
          queueMicrotask(callback)
        },
      })
    },
    async send(method, params) {
      if (method === 'Page.getLayoutMetrics') return { cssContentSize: { height } }
      assert.equal(method, 'Page.captureScreenshot')
      events.push(['capture', y, location.hash, params.clip.y, params.clip.height, params.captureBeyondViewport])
      captures++
      if (params.captureBeyondViewport) return { data: png.toString('base64') }
      const { x, y: top, height: length, width } = params.clip
      assert.ok(top >= y && top + length <= y + viewport, 'tile must fit inside the current viewport')
      if (captureError && top > 0) throw captureError
      const { default: sharp } = await import('sharp')
      const bytes = await sharp(png).extract({ left: x, top, width: captureWidth, height: length }).png().toBuffer()
      assert.ok(width <= captureWidth)
      return { data: bytes.toString('base64') }
    },
  }
  return { page, events }
}

async function resultPng(painted, height = captureHeight) {
  const { default: sharp } = await import('sharp')
  const pixels = Buffer.alloc(captureWidth * height * 3, 255)
  for (let y = 0; y < height; y++) pixels[y * captureWidth * 3] = y
  for (const [x, y] of [[1, 4], [1, 8], ...painted.map(row => [4, row])]) {
    pixels.set([30, 90, 150], 3 * (y * captureWidth + x))
  }
  return sharp(pixels, { raw: { width: captureWidth, height, channels: 3 } }).png().toBuffer()
}

test('tiled capture decodes each viewport, crops the last tile, and preserves all document rows', async t => {
  const folder = await temporaryDirectory('pvhv-capture-sweep-')
  t.after(() => rm(folder, { recursive: true, force: true }))
  const png = await resultPng([6, 9])
  const { page, events } = capturePage(png, { positioned: [
    { position: 'fixed', visible: false },
    { position: 'fixed', screenReaderOnly: true },
  ] })
  const file = join(folder, 'capture.png')
  assert.equal(await capture(page, captureWidth, file), captureHeight)
  assert.deepEqual(events, [
    ['scroll', 0, 0], ['decode', 'teaser', 0, 2], ['capture', 0, '#results', 0, 4, undefined],
    ['scroll', 4, 4], ['decode', 'first result', 4, 2], ['capture', 4, '#results', 4, 4, undefined],
    ['scroll', 8, 7], ['decode', 'first result', 7, 2], ['decode', 'second result', 7, 2],
    ['capture', 7, '#results', 8, 3, undefined], ['scroll', 0, 0],
  ])
  const { default: sharp } = await import('sharp')
  const raw = input => sharp(input).removeAlpha().raw().toBuffer({ resolveWithObject: true })
  assert.deepEqual(await raw(file), await raw(png))
})

test('tiled capture uses one clipped tile for a short page and no extra tile for an exact fit', async t => {
  const folder = await temporaryDirectory('pvhv-capture-tile-count-')
  t.after(() => rm(folder, { recursive: true, force: true }))
  for (const [height, viewport, lengths] of [[11, 12, [11]], [12, 4, [4, 4, 4]]]) {
    const { page, events } = capturePage(await resultPng([6, 9], height), { height, viewport })
    assert.equal(await capture(page, captureWidth, join(folder, height + '.png')), height)
    assert.deepEqual(events.filter(event => event[0] === 'capture').map(event => event[4]), lengths)
  }
})

test('tiled capture rejects visible fixed or sticky elements by selector before capturing', async t => {
  const folder = await temporaryDirectory('pvhv-capture-positioned-')
  t.after(() => rm(folder, { recursive: true, force: true }))
  const png = await resultPng([6, 9])
  const file = join(folder, 'positioned.png')
  for (const [element, error] of [
    [{ id: 'toolbar', position: 'fixed' }, /fixed element #toolbar/],
    [{ localName: 'header', classList: ['floating'], position: 'sticky' }, /sticky element header\.floating/],
  ]) {
    const { page, events } = capturePage(png, { positioned: [element] })
    await assert.rejects(capture(page, captureWidth, file), error)
    assert.deepEqual(events, [])
    await assert.rejects(readFile(file), { code: 'ENOENT' })
  }
})

test('full-page capture rejects uniform interiors for either results image before writing the PNG', async t => {
  const folder = await temporaryDirectory('pvhv-capture-uniform-')
  t.after(() => rm(folder, { recursive: true, force: true }))
  for (const [painted, blank] of [[6, 2], [9, 1]]) {
    const { page } = capturePage(await resultPng([painted]))
    const file = join(folder, 'blank-' + blank + '.png')
    await assert.rejects(capture(page, captureWidth, file), new RegExp(`Results image ${blank} is uniform`))
    await assert.rejects(readFile(file), { code: 'ENOENT' })
  }
})

test('full-page capture restores the scroll position and writes no PNG when decoding fails', async t => {
  const folder = await temporaryDirectory('pvhv-capture-undecodable-')
  t.after(() => rm(folder, { recursive: true, force: true }))
  const error = new Error('image decode failed')
  const { page, events } = capturePage(await resultPng([6, 9]), { decodeError: error })
  const file = join(folder, 'undecodable.png')
  await assert.rejects(capture(page, captureWidth, file), candidate => candidate === error)
  assert.deepEqual(events.at(-1), ['scroll', 0, 0])
  await assert.rejects(readFile(file), { code: 'ENOENT' })
})

test('a tile failure leaves no PNG and keeps its error if scroll restoration also fails', async t => {
  const folder = await temporaryDirectory('pvhv-capture-interrupted-')
  t.after(() => rm(folder, { recursive: true, force: true }))
  const captureError = new Error('Chrome DevTools disconnected')
  const restoreError = new Error('DevTools timed out: Runtime.evaluate')
  const png = await resultPng([6, 9])
  const file = join(folder, 'interrupted.png')
  for (const error of [captureError, undefined]) {
    const { page } = capturePage(png, { captureError: error, restoreError })
    await assert.rejects(capture(page, captureWidth, file), observed => observed === (error ?? restoreError))
    await assert.rejects(readFile(file), { code: 'ENOENT' })
  }
  const { page } = capturePage(png)
  assert.equal(await capture(page, captureWidth, file), captureHeight)
})

test('tiled capture rejects an invalid viewport or a tile outside the actual scroll position', async t => {
  const folder = await temporaryDirectory('pvhv-capture-viewport-')
  t.after(() => rm(folder, { recursive: true, force: true }))
  const png = await resultPng([6, 9])
  const file = join(folder, 'invalid-viewport.png')
  for (const [options, error] of [
    [{ viewport: 0 }, /Screenshot dimensions/],
    [{ scrollLimit: 0 }, /Screenshot tile outside viewport/],
  ]) {
    const { page } = capturePage(png, options)
    await assert.rejects(capture(page, captureWidth, file), error)
    await assert.rejects(readFile(file), { code: 'ENOENT' })
  }
})

test('full-page capture rejects a missing image, out-of-bounds image, or incorrectly sized PNG', async t => {
  const folder = await temporaryDirectory('pvhv-capture-bounds-')
  t.after(() => rm(folder, { recursive: true, force: true }))
  const file = join(folder, 'invalid.png')
  const png = await resultPng([6, 9])
  for (const [results, width, error] of [
    [[1], captureWidth, /Results screenshot image count/],
    [[1, 3], captureWidth, /Results image 2 screenshot bounds/],
    [[1, 2], captureWidth - 1, /Screenshot did not capture the full page at the expected resolution/],
  ]) {
    const { page } = capturePage(png, { results })
    await assert.rejects(capture(page, width, file), error)
    await assert.rejects(readFile(file), { code: 'ENOENT' })
  }
})

test('Lighthouse requires expected final URL, finite scores and no runtime error', () => {
  const url = 'http://127.0.0.1:1234/pvhv/ko/?theme=light'
  const report = {
    finalDisplayedUrl: url,
    categories: { performance: { score: 0.5 }, accessibility: { score: 1 } },
  }
  assert.deepEqual(readRun(report, url), { finalUrl: url, scores: { performance: 50, accessibility: 100 } })
  assert.throws(() => readRun(report, url.replace('1234', '1235')), /Expected Lighthouse to reach/)
  assert.throws(() => readRun(report, url.replace('/ko/', '/')), /Expected Lighthouse to reach/)
  assert.throws(() => readRun({ ...report, runtimeError: { code: 'FAILED' } }, url), /Lighthouse runtime error/)
  assert.throws(() => readRun({ ...report, categories: { performance: { score: null } } }, url), /Invalid Lighthouse performance/)
})

test('Lighthouse compares each language, device and category against three old runs', () => {
  const batch = {
    old: [61, 40, 53].map(performance => ({ scores: { performance, accessibility: 100 } })),
    new: [72, 53, 32].map(performance => ({ scores: { performance, accessibility: 100 } })),
  }
  const runs = {
    en: { mobile: batch, desktop: batch },
    ko: { mobile: structuredClone(batch), desktop: batch },
  }
  assert.equal(compare(runs).length, 8)
  assert.ok(compare(runs).every(row => row.pass))
  runs.ko.mobile.new[1].scores.performance = 52
  assert.deepEqual(compare(runs).filter(row => !row.pass),
    [{ lang: 'ko', preset: 'mobile', category: 'performance', old: 53, new: 52, pass: false }])
  runs.ko.mobile.new.pop()
  assert.throws(() => compare(runs), /Expected three Lighthouse runs/)
})
