import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, open, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import {
  loopback, outputArgument, renderedProblems, reserveOutputDirectory, temporaryDirectory, withEvidenceDirectory,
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

test('rendered audit checks each figure in place and preserves the pre-mount notice', () => {
  const records = [
    { selector: '#results', figure: null, excludeFigures: true, segments: ['Results', 'Intro'] },
    { selector: '#results figure', figure: 0, segments: ['Bistro credit'] },
    { selector: '#results figure', figure: 1, segments: ['Bistro credit'] },
    { selector: '#demo', figure: null, segments: ['Needs WebGL2', 'Demo note'] },
  ]
  const first = { innerText: 'Bistro credit', getClientRects: () => [{}] }
  const second = { ...first }
  const result = {
    innerText: 'Results\nIntro\nBistro credit\nBistro credit',
    getClientRects: () => [{}],
    querySelectorAll: () => [first, second],
  }
  const demo = { innerText: 'Demo note', getClientRects: () => [{}] }
  const selectors = { '#results': [result], '#results figure': [first, second], '#demo': [demo] }
  const document = { querySelectorAll: selector => selectors[selector] }
  const window = { __pvhvSiteFallbackText: 'Needs WebGL2' }
  const audit = () => Array.from(vm.runInNewContext(`(${renderedProblems.toString()})(records)`,
    { document, window, records }))
  assert.deepEqual(audit(), [])
  first.innerText = 'Caption only'
  window.__pvhvSiteFallbackText = ''
  assert.deepEqual(audit(), [
    '#results figure: missing rendered segment "Bistro credit"',
    '#demo: missing rendered segment "Needs WebGL2"',
  ])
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
