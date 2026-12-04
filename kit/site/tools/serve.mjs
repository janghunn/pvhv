import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { base } from '../build.mjs'
import { root } from '../vendor.mjs'

const exec = promisify(execFile)
export const baseline = 'b740fe4'
export const mount = base + '/'
const formats = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.bin': 'application/octet-stream',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.otf': 'font/otf',
  '.txt': 'text/plain; charset=utf-8',
}

export async function git(args, encoding = 'utf8') {
  const { stdout } = await exec('git', ['-C', root, ...args], { encoding, maxBuffer: 16 * 1024 * 1024 })
  return stdout
}

export async function siteCommit(ref = 'HEAD') {
  return (await git(['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'])).trim()
}

export async function committedFiles(commit, legacyDirectory) {
  if (!legacyDirectory) {
    await exec('python3', ['-B', 'kit/site/checks/publish_set.py', '--rev', commit], { cwd: root })
  }
  const listed = await git(['ls-tree', '-rz', commit, '--', 'docs'])
  const files = new Map()
  for (const entry of listed.split('\0').filter(Boolean)) {
    const [metadata, name] = entry.split('\t')
    const [mode, kind, id] = metadata.split(' ')
    const file = name.slice('docs/'.length)
    if (legacyDirectory && file.startsWith('_')) continue
    if (mode !== '100644' || kind !== 'blob') throw new Error('Invalid public file: ' + name)
    const content = legacyDirectory ? await readFile(resolve(legacyDirectory, name))
      : await git(['cat-file', 'blob', id], 'buffer')
    files.set(file, content)
  }
  return files
}

export function staticResponse(files, { method, url }) {
  if (method !== 'GET' && method !== 'HEAD') return { status: 405, headers: { Allow: 'GET, HEAD' } }
  let pathname
  try {
    pathname = decodeURIComponent(new URL(url, 'http://127.0.0.1').pathname)
    if (/[\x00-\x1f\\\x7f]/.test(pathname)) return { status: 400 }
  } catch {
    return { status: 400 }
  }
  if (pathname === '/favicon.ico') return { status: 204 }
  if (!pathname.startsWith(mount) || pathname.split('/').some(part => ['.', '..', '.git'].includes(part))) {
    return { status: 404 }
  }
  const relative = pathname.slice(mount.length)
  const name = relative === '' || relative === 'ko/' ? relative + 'index.html' : relative
  const body = files.get(name)
  if (!body) return { status: 404 }
  return {
    status: 200,
    headers: { 'Content-Type': formats[extname(name)] ?? 'application/octet-stream', 'Content-Length': body.length },
    body: method === 'HEAD' ? undefined : body,
  }
}

export async function startStaticServer(files, port = 0) {
  const server = createServer((request, response) => {
    const { status, headers, body } = staticResponse(files, request)
    response.writeHead(status, headers).end(body)
  })
  await new Promise((done, reject) => {
    server.once('error', reject)
    server.listen({ host: '127.0.0.1', port }, done)
  })
  return server
}

export function stopServer(server) {
  return new Promise(resolveClose => {
    server.close(resolveClose)
    server.closeAllConnections()
  })
}

async function main(args) {
  const [flag, value] = args
  const port = Number(value)
  if (args.length !== 2 || flag !== '--port' || !/^\d+$/.test(value) || port < 1 || port > 65535) {
    throw new Error('Usage: node kit/site/tools/serve.mjs --port <n>')
  }
  const commit = await siteCommit()
  const server = await startStaticServer(await committedFiles(commit), port)
  console.log(`Serving ${commit} at http://127.0.0.1:${port}${mount}`)
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => stopServer(server))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.stderr?.trim() || error.message)
    process.exitCode = 1
  })
}
