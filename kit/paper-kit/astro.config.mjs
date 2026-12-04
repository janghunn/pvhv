import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'astro/config'
import tailwind from '@tailwindcss/vite'

const repo = realpathSync(dirname(dirname(fileURLToPath(import.meta.url))))
const defaultOut = join(repo, 'paper-kit', 'dist-site')
const publicDir = fileURLToPath(new URL('./public/', import.meta.url))
export const outputMarker = '.paper-kit-output'
const previousMarker = Buffer.from('paper-kit static output\n')
let home = process.env.HOME
if (!home || !isAbsolute(home)) {
  try {
    home = userInfo().homedir
  } catch {
    home = undefined
  }
}
if (!home || !isAbsolute(home)) {
  try {
    home = homedir()
  } catch {
    home = undefined
  }
}
if (!home || !isAbsolute(home)) {
  throw new Error('Paper kit could not determine a home directory. Set HOME to an absolute path.')
}
const baselinePaths = ['janghunn.github.io', 'pvhv-page', 'accv2026-pavesplat', 'cc-orchestra-site']
  .map(name => join(home, 'pub', name))

function inside(parent, path) {
  const part = relative(parent, path)
  return part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part)
}

function canonicalDirectory(path) {
  if (!lstatSync(path, { throwIfNoEntry: false })) {
    return join(canonicalDirectory(dirname(path)), basename(path))
  }
  const actual = realpathSync(path)
  if (!statSync(actual).isDirectory()) throw new Error('PAPER_KIT_OUT is not a directory: ' + path)
  return actual
}

function isGitMarker(path) {
  let marker = lstatSync(path, { throwIfNoEntry: false })
  if (marker?.isSymbolicLink()) {
    try {
      marker = statSync(path)
    } catch {
      // An unresolved .git link may point to a checkout the build must preserve.
      return true
    }
  }
  if (marker?.isFile()) return readFileSync(path, 'utf8').startsWith('gitdir: ')
  return Boolean(marker?.isDirectory() && lstatSync(join(path, 'HEAD'), { throwIfNoEntry: false }))
}

function statGitEntry(path) {
  try {
    return statSync(path, { throwIfNoEntry: false })
  } catch (error) {
    if (error.code !== 'ELOOP' && error.code !== 'ENOTDIR') throw error
  }
}

function isGitDirectory(path) {
  const head = lstatSync(join(path, 'HEAD'), { throwIfNoEntry: false })
  return (head?.isFile() || head?.isSymbolicLink()) &&
    (statGitEntry(join(path, 'objects'))?.isDirectory() || statGitEntry(join(path, 'refs'))?.isDirectory() ||
      statGitEntry(join(path, 'commondir'))?.isFile())
}

function inGitTree(path) {
  for (;;) {
    if (isGitMarker(join(path, '.git')) || isGitDirectory(path)) return true
    const parent = dirname(path)
    if (parent === path) return false
    path = parent
  }
}

function containsGitTree(path, entries) {
  return isGitDirectory(path) || entries.some(entry => hasGitTree(join(path, entry.name), entry))
}

export function hasGitTree(path, entry = lstatSync(path, { throwIfNoEntry: false })) {
  return (basename(path) === '.git' && isGitMarker(path)) ||
    (entry?.isDirectory() && containsGitTree(path, readdirSync(path, { withFileTypes: true })))
}

export function inspectOutputDirectory() {
  const requested = process.env.PAPER_KIT_OUT ?? defaultOut
  if (!isAbsolute(requested)) throw new Error('PAPER_KIT_OUT must be an absolute path')
  const literalPath = resolve(requested)
  const outDir = canonicalDirectory(literalPath)
  const extraPaths = (process.env.PAPER_KIT_TEST_PROTECTED_PATHS ?? '').split(delimiter).filter(Boolean)
  for (const path of [...baselinePaths, ...extraPaths]) {
    if (!isAbsolute(path)) throw new Error('Additional Paper kit protected paths must be absolute')
    const literalProtectedPath = resolve(path)
    for (const protectedPath of [literalProtectedPath, canonicalDirectory(literalProtectedPath)]) {
      if ([literalPath, outDir].some(candidate => inside(protectedPath, candidate) || inside(candidate, protectedPath))) {
        throw new Error('Refusing PAPER_KIT_OUT inside or above a protected directory: ' + outDir)
      }
    }
  }

  if (outDir !== defaultOut &&
      [literalPath, outDir].some(path => inside(repo, path) || inside(path, repo) || inGitTree(path))) {
    throw new Error('Refusing PAPER_KIT_OUT inside or above a repository except paper-kit/dist-site: ' + outDir)
  }

  const entries = lstatSync(outDir, { throwIfNoEntry: false }) ? readdirSync(outDir, { withFileTypes: true }) : []
  if (entries.length) {
    const markerPath = join(outDir, outputMarker)
    const markerInfo = lstatSync(markerPath, { throwIfNoEntry: false })
    if (!markerInfo?.isFile() || (markerInfo.size !== 0 &&
        (markerInfo.size !== previousMarker.length || !readFileSync(markerPath).equals(previousMarker)))) {
      throw new Error('Refusing non-empty PAPER_KIT_OUT without a valid ' + outputMarker + ' marker: ' + outDir)
    }
    if (containsGitTree(outDir, entries)) {
      throw new Error('Refusing PAPER_KIT_OUT above a Git work tree: ' + outDir)
    }
  }
  return { outDir, entries: entries.map(entry => entry.name) }
}

export function resolveOutputDirectory() {
  return inspectOutputDirectory().outDir
}

const requestedBase = process.env.PAPER_KIT_BASE
if (requestedBase && !/^\/[a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*)*\/?$/.test(requestedBase)) {
  throw new Error('PAPER_KIT_BASE must be a root-relative path of lowercase letters, digits and hyphens')
}
const requestedAssets = process.env.PAPER_KIT_ASSET_DIR
let assetDir = publicDir
if (requestedAssets !== undefined) {
  if (!isAbsolute(requestedAssets) || !statSync(requestedAssets, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error('PAPER_KIT_ASSET_DIR must be an absolute, existing directory: ' + requestedAssets)
  }
  assetDir = realpathSync(requestedAssets)
}

export default defineConfig({
  output: 'static',
  outDir: resolveOutputDirectory(),
  base: requestedBase ? requestedBase.replace(/\/?$/, '/') : '/',
  trailingSlash: 'always',
  build: { format: 'directory', inlineStylesheets: 'always' },
  vite: {
    plugins: [tailwind()],
    define: { __PAPER_KIT_PUBLIC_DIR__: JSON.stringify(assetDir) },
    // The locked runner clears old output while keeping its ownership marker.
    build: { assetsInlineLimit: 0, emptyOutDir: false },
  },
})
