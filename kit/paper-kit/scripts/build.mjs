import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { mkdir, open, readdir, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { hasGitTree, inspectOutputDirectory, outputMarker } from '../astro.config.mjs'

const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const lockDir = join(root, 'paper-kit', '.astro')
const lockPath = join(lockDir, 'build.lock')
await mkdir(lockDir, { recursive: true })

// Keep the same inode for every waiter. The OS releases the lock when the last
// process holding its descriptor exits, including after an interrupted build.
const flags = constants.O_RDWR | constants.O_NOFOLLOW
const lock = await open(lockPath, flags | constants.O_CREAT | constants.O_EXCL, 0o600).catch(error => {
  if (error.code === 'EEXIST') return open(lockPath, flags)
  throw error
})

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: root,
      env: { ...process.env, ASTRO_TELEMETRY_DISABLED: '1' },
      stdio: ['inherit', 'inherit', 'inherit', lock.fd],
    })
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      if (code === 0) resolve()
      else reject(new Error(command + ' exited with ' + (signal ?? code)))
    })
  })
}

async function assertNoNewOutputEntries(outDir, knownEntries) {
  for (const entry of await readdir(outDir)) {
    if (entry !== outputMarker && !knownEntries.has(entry)) {
      throw new Error('Refusing PAPER_KIT_OUT entry added after the scan: ' + join(outDir, entry))
    }
  }
}

try {
  // tools/check.py locks the repository directory, not this file.
  await run('flock', ['--exclusive', '3'])
  const previousPid = Number(await lock.readFile('utf8'))
  if (Number.isSafeInteger(previousPid) && previousPid > 0 && previousPid <= 2147483647) {
    try {
      process.kill(previousPid, 0)
    } catch (error) {
      if (error.code === 'ESRCH') console.warn('Recovered Paper kit build lock from exited PID ' + previousPid)
      else if (error.code !== 'EPERM') throw error
    }
  }
  await lock.truncate(0)
  await lock.write(String(process.pid) + '\n', 0, 'utf8')
  try {
    const { outDir, entries } = inspectOutputDirectory()
    const entriesToRemove = new Set(entries)
    entriesToRemove.delete(outputMarker)
    await mkdir(outDir, { recursive: true })
    const marker = await open(join(outDir, outputMarker), 'wx').catch(error => {
      if (error.code !== 'EEXIST') throw error
    })
    await marker?.close()
    await run(process.execPath, [fileURLToPath(new URL('./stage-fonts.mjs', import.meta.url))])
    await assertNoNewOutputEntries(outDir, entriesToRemove)
    for (const entry of entriesToRemove) {
      const path = join(outDir, entry)
      if (hasGitTree(path)) throw new Error('Refusing PAPER_KIT_OUT entry containing a Git work tree: ' + path)
      await rm(path, { recursive: true, force: true })
    }
    await assertNoNewOutputEntries(outDir, new Set())
    await run(process.execPath, ['node_modules/astro/bin/astro.mjs', 'build', '--root', 'paper-kit'])
  } finally {
    await lock.truncate(0)
  }
} finally {
  await lock.close()
}
