import { spawn, spawnSync } from 'node:child_process'
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkVendor, root, withSiteLock } from './vendor.mjs'

const pages = ['index.html', 'ko/index.html']
const directories = ['_astro', 'ko', 'fonts']
const marker = '.paper-kit-output'
export const base = '/pvhv'
const fontPaths = ['Geist-Variable.woff2', 'GeistMono-Variable.woff2', 'SCDream4.otf', 'SCDream6.otf',
  'LICENSE-S-Core-Dream.txt', 'LICENSE-S-Core-Dream.png', 'OFL-Geist.txt', 'SHA256SUMS']
  .map(name => 'fonts/' + name)

export async function inventory(directory, names = ['index.html', ...directories], checkDirectory = () => {}) {
  const files = new Map()
  async function visit(path) {
    const target = join(directory, path)
    const info = await lstat(target).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (!info) return
    if (path.split('/').includes('.git')) throw new Error('Git metadata in output: ' + path)
    if (info.isDirectory()) {
      checkDirectory(path)
      for (const child of (await readdir(target)).sort()) await visit(path + '/' + child)
    } else if (info.isFile()) {
      files.set(path, await readFile(target))
    } else {
      throw new Error('Expected regular output file or directory: ' + path)
    }
  }
  for (const name of names) await visit(name)
  return files
}

export function differences(expected, actual) {
  const problems = []
  for (const [path, bytes] of expected) {
    if (!actual.has(path)) problems.push('Missing: ' + path)
    else if (!bytes.equals(actual.get(path))) problems.push('Changed: ' + path)
  }
  for (const path of actual.keys()) {
    if (!expected.has(path)) problems.push('Extra: ' + path)
  }
  return problems
}

export async function validateStaging(stage, assets) {
  const staged = await inventory(stage, (await readdir(stage)).sort(), path => {
    if (!directories.includes(path) && !path.startsWith('_astro/')) {
      throw new Error('Unexpected staged directory: ' + path)
    }
  })
  const problems = []
  if (staged.get(marker)?.length !== 0) problems.push('Missing or invalid staging marker: ' + marker)
  staged.delete(marker)
  for (const path of staged.keys()) {
    if (!pages.includes(path) && !fontPaths.includes(path) && !path.startsWith('_astro/')) {
      problems.push('Unexpected staged file: ' + path)
    }
  }
  for (const page of pages) {
    if (!staged.get(page)?.length) problems.push('Missing or empty staged page: ' + page)
  }
  if (![...staged.keys()].some(path => path.startsWith('_astro/'))) problems.push('Missing staged _astro files')
  for (const path of fontPaths) {
    const expected = await readFile(join(assets, path))
    if (!staged.has(path)) problems.push('Missing staged font: ' + path)
    else if (!expected.equals(staged.get(path))) problems.push('Changed staged font: ' + path)
  }
  if (problems.length) throw new Error(problems.join('\n'))
  return staged
}

function build(stage, lock) {
  return new Promise((done, reject) => {
    const child = spawn(process.execPath, ['kit/paper-kit/scripts/build.mjs'], {
      cwd: root,
      env: { ...process.env, PAPER_KIT_BASE: base, PAPER_KIT_ASSET_DIR: join(root, 'docs'), PAPER_KIT_OUT: stage },
      stdio: ['inherit', 'inherit', 'inherit', lock],
    })
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      if (code === 0) done()
      else reject(new Error('Paper kit build exited with ' + (signal ?? code)))
    })
  })
}

export async function publish(docs, staged, current, scratch) {
  const pending = await mkdtemp(join(scratch, 'publish-'))
  try {
    for (const [path, bytes] of staged) {
      const target = join(pending, path)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, bytes)
    }
    for (const path of staged.keys()) {
      await mkdir(dirname(join(docs, path)), { recursive: true })
      const target = join(docs, path)
      const info = await lstat(target).catch(error => {
        if (error.code !== 'ENOENT') throw error
      })
      if (info && !info.isFile()) throw new Error('Expected regular output file: ' + path)
    }
    // Install the referenced assets before replacing either HTML entry point.
    const order = [...staged.keys()].filter(path => !pages.includes(path)).concat(pages)
    for (const path of order) await rename(join(pending, path), join(docs, path))
    for (const path of current.keys()) {
      if (!staged.has(path)) await rm(join(docs, path))
    }
  } finally {
    await rm(pending, { recursive: true, force: true })
  }
}

async function entries(directory) {
  return readdir(directory, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return []
    throw error
  })
}

async function requireDirectory(path) {
  const info = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (info && !info.isDirectory()) throw new Error('Expected directory: ' + path)
}

export async function cleanStagedFonts(kit) {
  const publicPath = join(kit, 'public')
  const generated = join(kit, '.generated')
  await requireDirectory(publicPath)
  await requireDirectory(generated)
  const unexpected = (await entries(publicPath)).find(entry => entry.name !== 'fonts' || !entry.isDirectory())
  if (unexpected) throw new Error('unexpected file in kit/paper-kit/public: ' + unexpected.name)
  const unknownFont = (await entries(join(publicPath, 'fonts')))
    .find(entry => !entry.isFile() || !fontPaths.includes('fonts/' + entry.name))
  if (unknownFont) throw new Error('unexpected file in kit/paper-kit/public/fonts: ' + unknownFont.name)
  await rm(join(generated, 'fonts.css'), { force: true })
  for (const path of fontPaths) await rm(join(publicPath, path), { force: true })
}

async function main(args) {
  const check = args.length === 1 && args[0] === '--check'
  if (args.length && !check) throw new Error('Usage: node kit/site/build.mjs [--check]')
  console.log('node ' + process.version)
  const npm = spawnSync('npm', ['--version'], { stdio: 'inherit' })
  if (npm.error) throw npm.error
  if (npm.status !== 0) throw new Error('npm --version exited with ' + (npm.signal ?? npm.status))
  const [major, minor] = process.versions.node.split('.').map(Number)
  if (major < 22 || (major === 22 && minor < 19)) throw new Error('Node 22.19 or newer is required')
  const docs = join(root, 'docs')
  const abort = new AbortController()
  const interrupt = signal => abort.abort(new Error('Interrupted by ' + signal))
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', interrupt)
  try {
    await withSiteLock(root, async lock => {
      abort.signal.throwIfAborted()
      await checkVendor(root)
      await requireDirectory(docs)
      for (const directory of directories) await requireDirectory(join(docs, directory))
      const current = await inventory(docs, undefined, path => {
        if (pages.includes(path)) throw new Error('Expected regular output file: ' + path)
      })
      await cleanStagedFonts(join(root, 'kit/paper-kit'))
      const stage = await mkdtemp(join(tmpdir(), 'pvhv-site-'))
      try {
        await build(stage, lock)
        abort.signal.throwIfAborted()
        const staged = await validateStaging(stage, join(root, 'kit/assets'))
        abort.signal.throwIfAborted()
        if (check) {
          const problems = differences(staged, current)
          if (problems.length) throw new Error(problems.join('\n'))
        } else {
          await publish(docs, staged, current, join(root, 'kit/paper-kit/.astro'))
        }
        console.log(`BUILD${check ? '-CHECK' : ''}: PASS (${staged.size} files)`)
      } finally {
        await rm(stage, { recursive: true, force: true })
      }
    })
  } finally {
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    console.error('BUILD: ' + error.message)
    process.exitCode = 1
  })
}
