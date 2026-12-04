import { execFile } from 'node:child_process'
import { rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { chromePath, outputArgument, temporaryDirectory, withEvidenceDirectory } from './browser_check.mjs'
import { baseline, committedFiles, git, mount, siteCommit, startStaticServer, stopServer } from './serve.mjs'
import { root } from '../vendor.mjs'

const exec = promisify(execFile)
const lighthouse = path.join(root, 'kit/node_modules/.bin/lighthouse')
const presets = ['mobile', 'desktop']
const categories = ['performance', 'accessibility']
const chromeFlags = '--headless=new --lang=en-US'
const repeats = 3

export function readRun(report, expectedUrl) {
  if (report.runtimeError) throw new Error('Lighthouse runtime error: ' + JSON.stringify(report.runtimeError))
  if (report.finalDisplayedUrl !== expectedUrl) {
    throw new Error(`Expected Lighthouse to reach ${expectedUrl}, got ${report.finalDisplayedUrl}`)
  }
  const scores = Object.fromEntries(categories.map(category => {
    const score = report.categories?.[category]?.score
    if (!Number.isFinite(score) || score < 0 || score > 1) {
      throw new Error('Invalid Lighthouse ' + category + ' score: ' + score)
    }
    return [category, score * 100]
  }))
  return { finalUrl: report.finalDisplayedUrl, scores }
}

export function compare(runs) {
  const rows = []
  for (const lang of ['en', 'ko']) {
    for (const preset of presets) {
      for (const category of categories) {
        const median = side => {
          const batch = runs[lang]?.[preset]?.[side]
          if (batch?.length !== repeats) throw new Error('Expected three Lighthouse runs per preset and side')
          return batch.map(run => run.scores[category]).sort((a, b) => a - b)[1]
        }
        const old = median('old')
        const current = median('new')
        rows.push({ lang, preset, category, old, new: current, pass: current >= old })
      }
    }
  }
  return rows
}

async function assertServed(url, expected, signal) {
  const response = await fetch(url, { signal, redirect: 'error' })
  if (!response.ok || !expected.equals(Buffer.from(await response.arrayBuffer()))) {
    throw new Error('Served HTML differs from its committed blob: ' + url)
  }
}

async function main() {
  const out = await outputArgument(process.argv.slice(2), '--out', 'lighthouse')
  const chrome = await chromePath()
  const abort = new AbortController()
  const interrupt = signal => abort.abort(new Error('Interrupted by ' + signal))
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', interrupt)
  const servers = []
  let temporary
  const run = async (command, args) => {
    try {
      const { stdout } = await exec(command, args, {
        signal: abort.signal, timeout: 120000, maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, CHROME_PATH: chrome },
      })
      return stdout.trim()
    } catch (error) {
      abort.signal.throwIfAborted()
      throw new Error(error.stderr?.trim() || error.message)
    }
  }
  try {
    const version = await run(lighthouse, ['--version'])
    if (version !== '13.7.0') throw new Error('Expected Lighthouse 13.7.0, got ' + version)
    const chromeVersion = await run(chrome, ['--version'])
    const commits = { old: await siteCommit(baseline), new: await siteCommit() }
    const current = await committedFiles(commits.new)
    temporary = await temporaryDirectory('pvhv-lighthouse-')
    const archive = path.join(temporary, 'baseline.tar')
    await writeFile(archive, await git(['archive', commits.old, 'docs'], 'buffer'), { flag: 'wx' })
    await run('tar', ['-xf', archive, '-C', temporary])
    const old = await committedFiles(commits.old, temporary)
    await withEvidenceDirectory(out, async () => {
      servers.push(await startStaticServer(old))
      servers.push(await startStaticServer(current))
      const [before, after] = servers.map(server => 'http://127.0.0.1:' + server.address().port + mount)
      const oldHtml = await git(['show', commits.old + ':docs/index.html'], 'buffer')
      const runs = {}
      for (const lang of ['en', 'ko']) {
        const page = lang === 'en' ? 'index.html' : 'ko/index.html'
        const urls = {
          old: before + '?theme=light&lang=' + lang,
          new: after + (lang === 'ko' ? 'ko/' : '') + '?theme=light',
        }
        await assertServed(urls.old, oldHtml, abort.signal)
        await assertServed(urls.new, await git(['show', commits.new + ':docs/' + page], 'buffer'), abort.signal)
        runs[lang] = {}
        for (const preset of presets) {
          const batch = runs[lang][preset] = { old: [], new: [] }
          for (let iteration = 1; iteration <= repeats; iteration++) {
            for (const [side, url] of Object.entries(urls)) {
              const raw = await run(lighthouse, [
                url, '--chrome-flags=' + chromeFlags, '--only-categories=' + categories.join(','),
                '--output=json', '--output-path=stdout', ...(preset === 'desktop' ? ['--preset=desktop'] : []),
              ])
              const reading = readRun(JSON.parse(raw), url)
              batch[side].push(reading)
              console.log(`${side} ${lang} ${preset} ${iteration}: performance=${reading.scores.performance} accessibility=${reading.scores.accessibility}`)
            }
          }
        }
      }
      const medians = compare(runs)
      const pass = medians.every(row => row.pass)
      console.log('| Language | Preset | Category | OLD median | NEW median |')
      console.log('| --- | --- | --- | ---: | ---: |')
      for (const row of medians) {
        console.log(`| ${row.lang} | ${row.preset} | ${row.category} | ${row.old} | ${row.new} |`)
      }
      if (out) {
        const report = { commits, chrome: chromeVersion, lighthouse: version, runs, medians, pass }
        const pending = path.join(out, '.lighthouse.json')
        await writeFile(pending, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
        await rename(pending, path.join(out, 'lighthouse.json'))
      }
      console.log('LIGHTHOUSE: ' + (pass ? 'PASS' : 'FAIL'))
      process.exitCode = pass ? 0 : 1
    })
  } finally {
    try {
      await Promise.all(servers.map(stopServer))
    } finally {
      if (temporary) await rm(temporary, { recursive: true, force: true })
      process.off('SIGINT', interrupt)
      process.off('SIGTERM', interrupt)
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error.stderr?.trim() || error.message)
    console.error('LIGHTHOUSE: FAIL')
    process.exitCode = 1
  })
}
