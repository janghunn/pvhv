import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const root = fileURLToPath(new URL('../../', import.meta.url))
const studioName = 'web-style-studio'
const manifestPath = 'kit/VENDOR.json'
const lockDir = 'kit/paper-kit/.astro'
const required = [
  'package.json', 'package-lock.json', 'dist/theme.css', 'dist/fonts.css',
  ...['Geist-Variable.woff2', 'GeistMono-Variable.woff2', 'SCDream4.otf', 'SCDream6.otf',
    'LICENSE-S-Core-Dream.txt', 'LICENSE-S-Core-Dream.png', 'OFL-Geist.txt', 'SHA256SUMS']
    .map(name => 'assets/fonts/' + name),
  'paper-kit/astro.config.mjs', 'paper-kit/tsconfig.json',
  'paper-kit/scripts/build.mjs', 'paper-kit/scripts/stage-fonts.mjs',
  'paper-kit/content/cv.en.json', 'paper-kit/content/cv.ko.json',
]
const prefixes = ['layouts', 'components', 'lib', 'styles', 'scripts']
  .map(name => 'paper-kit/src/' + name + '/')
const fullSha = /^[0-9a-f]{40}$/
const isVendored = path => required.includes(path) || prefixes.some(prefix => path.startsWith(prefix))
const isOwned = path => path === manifestPath || path.startsWith('kit/site/') ||
  /^kit\/paper-kit\/(content\/(project|ui)\.(en|ko)\.json$|src\/(pages|site)\/)/.test(path)

function git(directory, args) {
  return execFileSync('git', ['-C', directory, ...args], {
    maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  })
}

const paths = bytes => bytes.toString('utf8').split('\0').filter(Boolean)
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const safePath = path => path.split('/').every(part => part && !['.', '..', '.git'].includes(part))

async function directory(repo, path, create = false) {
  let current = repo
  for (const part of path.split('/')) {
    current = join(current, part)
    if (create) await mkdir(current).catch(error => { if (error.code !== 'EEXIST') throw error })
    if (!(await lstat(current)).isDirectory()) throw new Error('Expected directory: ' + current)
  }
}

export async function withSiteLock(repo, operation) {
  await directory(repo, lockDir, true)
  const lock = await open(join(repo, lockDir, 'site.lock'),
    constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600)
  try {
    await new Promise((done, reject) => {
      const child = spawn('flock', ['--exclusive', '3'], {
        stdio: ['ignore', 'ignore', 'inherit', lock.fd],
      })
      child.once('error', reject)
      child.once('exit', (code, signal) => {
        if (code === 0) done()
        else reject(new Error('flock exited with ' + (signal ?? code)))
      })
    })
    return await operation(lock.fd)
  } finally {
    await lock.close()
  }
}

function validatePaths(files) {
  const errors = []
  for (const path of files) {
    if (!safePath(path) || !isVendored(path)) errors.push('Unexpected vendored path: ' + path)
  }
  for (const path of required) {
    if (!files.includes(path)) errors.push('Missing from vendor set: ' + path)
  }
  for (const prefix of prefixes) {
    if (!files.some(path => path.startsWith(prefix))) errors.push('Missing vendor tree: ' + prefix)
  }
  return errors
}

function studioPaths(studio, commit) {
  return paths(git(studio, ['ls-tree', '-r', '--name-only', '-z', commit])).filter(isVendored).sort()
}

async function readRegular(repo, path) {
  await directory(repo, dirname(path))
  const target = join(repo, path)
  if (!(await lstat(target)).isFile()) throw new Error('Expected regular file: ' + path)
  return readFile(target)
}

// The caller holds the site lock.
export async function checkVendor(repo, studio) {
  const manifest = JSON.parse(await readRegular(repo, manifestPath))
  if (manifest?.studio !== studioName || typeof manifest.commit !== 'string' || !fullSha.test(manifest.commit) ||
      !manifest.files || typeof manifest.files !== 'object' || Array.isArray(manifest.files)) {
    throw new Error('Invalid kit/VENDOR.json')
  }
  const files = Object.keys(manifest.files)
  const errors = validatePaths(files)
  const listed = new Set(files)
  const siteFiles = new Set(paths(git(repo, ['ls-files', '-co', '--exclude-standard', '-z', '--', 'kit'])))
  for (const path of siteFiles) {
    if (!isOwned(path) && !listed.has(path.slice(4))) {
      const info = await lstat(join(repo, path)).catch(error => {
        if (error.code !== 'ENOENT') throw error
      })
      if (info) errors.push('Unlisted kit file: ' + path)
    }
  }
  let expected
  if (studio) {
    expected = new Set(studioPaths(studio, manifest.commit))
    for (const path of expected) {
      if (!listed.has(path)) errors.push('Missing studio path from manifest: ' + path)
    }
  }
  for (const path of files) {
    if (!safePath(path) || !isVendored(path)) continue
    const recorded = manifest.files[path]
    if (typeof recorded !== 'string' || !/^[0-9a-f]{64}$/.test(recorded)) {
      errors.push('Invalid vendor hash: ' + path)
      continue
    }
    try {
      const bytes = await readRegular(repo, 'kit/' + path)
      if (digest(bytes) !== recorded) errors.push('Hash mismatch: ' + path)
      if (expected && (!expected.has(path) || !bytes.equals(git(studio, ['show', manifest.commit + ':' + path])))) {
        errors.push('Studio mismatch: ' + path)
      }
    } catch (error) {
      errors.push('Cannot verify ' + path + ': ' + (error.code ?? error.message))
    }
  }
  if (errors.length) throw new Error(errors.join('\n'))
  return manifest
}

async function update(repo, studio, ref) {
  const commit = git(studio, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'])
    .toString('utf8').trim()
  if (!fullSha.test(commit)) throw new Error('Invalid studio commit: ' + commit)
  const files = studioPaths(studio, commit)
  const errors = validatePaths(files)
  if (errors.length) throw new Error(errors.join('\n'))

  const temporary = await mkdtemp(join(repo, lockDir, 'vendor-'))
  try {
    const hashes = {}
    const manifest = join(temporary, 'VENDOR.json')
    for (const path of files) {
      const bytes = git(studio, ['show', commit + ':' + path])
      const target = join(temporary, path)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, bytes)
      hashes[path] = digest(bytes)
    }
    await writeFile(manifest, JSON.stringify({ studio: studioName, commit, files: hashes }, null, 2) + '\n')

    const previous = paths(git(repo, ['ls-files', '-co', '--exclude-standard', '-z', '--', 'kit']))
      .map(path => path.slice(4)).filter(path => safePath(path) && isVendored(path))
    for (const path of new Set([...previous, ...files])) {
      await directory(repo, dirname('kit/' + path), true)
      const info = await lstat(join(repo, 'kit', path)).catch(error => {
        if (error.code !== 'ENOENT') throw error
      })
      if (info && !info.isFile()) throw new Error('Expected regular file: ' + path)
    }
    // Withhold the manifest until every replacement and deletion has completed.
    await rm(join(repo, manifestPath), { force: true })
    for (const path of files) await rename(join(temporary, path), join(repo, 'kit', path))
    for (const path of previous) {
      if (!Object.hasOwn(hashes, path)) await rm(join(repo, 'kit', path), { force: true })
    }
    await rename(manifest, join(repo, manifestPath))
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

async function main([command, ...args]) {
  const options = new Map()
  for (let index = 0; index < args.length; index += 2) {
    const [key, value] = args.slice(index, index + 2)
    if (!['--studio', '--commit'].includes(key) || options.has(key) || !value || value.startsWith('--')) break
    options.set(key, value)
  }
  const studio = options.get('--studio')
  const commit = options.get('--commit')
  if (options.size * 2 !== args.length ||
      !(command === 'check' && !commit || command === 'update' && studio && commit)) {
    throw new Error('Usage: node kit/site/vendor.mjs check [--studio <path>] | update --studio <path> --commit <sha>')
  }
  await withSiteLock(root, async () => {
    if (command === 'update') await update(root, studio, commit)
    const manifest = await checkVendor(root, studio)
    console.log(`VENDOR: PASS (${Object.keys(manifest.files).length} files, studio ${manifest.commit})`)
  })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    for (const problem of error.message.split('\n')) console.error('VENDOR: ' + problem)
    process.exitCode = 1
  })
}
