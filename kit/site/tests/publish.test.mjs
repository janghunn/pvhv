import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmod, lstat, mkdir, mkdtemp, open, readFile, readdir, readlink, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import test from 'node:test'
import { inventory, publish } from '../build.mjs'

const out = 'docs'
const area = 'kit/paper-kit/.astro'
const published = {
  'index.html': 'EN 1',
  'ko/index.html': 'KO 1',
  '_astro/old.js': 'old asset',
  '_astro/shared.css': 'shared',
  'fonts/a.txt': 'font 1',
}
const staged = new Map(Object.entries({
  'fonts/a.txt': 'font 2',
  '_astro/shared.css': 'shared',
  '_astro/new.js': 'new asset',
  'index.html': 'EN 2',
  'ko/index.html': 'KO 2',
}).map(([path, bytes]) => [path, Buffer.from(bytes)]))

const gitStdio = ['ignore', 'pipe', 'pipe']
const gitLocalNames = execFileSync('git', ['rev-parse', '--local-env-vars'], { stdio: gitStdio })
  .toString().trim().split('\n')

function fixtureGitEnv() {
  const env = { ...process.env }
  for (const name of gitLocalNames) delete env[name]
  return env
}

function git(dir, args, env = fixtureGitEnv()) {
  return execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], {
    env, stdio: gitStdio,
  })
}

async function temporary(t) {
  const dir = await mkdtemp(join(tmpdir(), 'pvhv-publish-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function fixture(t, init = []) {
  const dir = await temporary(t)
  git(dir, ['init', '-q', ...init])
  for (const [path, bytes] of Object.entries(published)) {
    const target = join(dir, out, path)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, bytes)
  }
  git(dir, ['add', '-A'])
  git(dir, ['commit', '-q', '-m', 'published'])
  return dir
}

function setEnv(t, name, value) {
  const previous = process.env[name]
  t.after(() => {
    if (previous === undefined) delete process.env[name]
    else process.env[name] = previous
  })
  process.env[name] = value
}

async function areaEntries(dir) {
  return readdir(join(dir, area)).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return []
  })
}

async function pending(dir) {
  return (await areaEntries(dir)).filter(name => name.startsWith('publish-'))
}

async function replaced(dir) {
  return (await areaEntries(dir)).filter(name => name.startsWith('replaced-'))
}

async function keptDirectory(dir) {
  const names = await replaced(dir)
  assert.equal(names.length, 1)
  return join(area, names[0])
}

async function assertKeptError(dir, attempt, checkMessage) {
  let message
  await assert.rejects(attempt, error => {
    message = error.message
    return true
  })
  const kept = await keptDirectory(dir)
  const suffix = `\nKept the replaced and removed files in ${kept}`
  assert.ok(message.endsWith(suffix), message)
  checkMessage(message.slice(0, -suffix.length), kept)
  assert.deepEqual(await pending(dir), [])
  return kept
}

function changedDuringPublish(dir, action, path) {
  return (message, kept) => {
    assert.equal(message, `refusing to ${action} ${out}/${path}: it changed during publish; its bytes are at ${join(dir, kept, out, path)}`)
  }
}

async function assertPlanningRefusal(dir, ...lines) {
  const before = await inventory(join(dir, out))
  await assert.rejects(publish(dir, staged), {
    message: [...lines, 'Commit or restore these files, then rebuild.'].join('\n'),
  })
  assert.deepEqual(await inventory(join(dir, out)), before)
  assert.deepEqual(await areaEntries(dir), [])
}

test('publish refuses every destination with uncommitted changes before touching output', async t => {
  const cases = [
    ['edited page', dir => writeFile(join(dir, out, 'index.html'), 'edited'),
      `refusing to replace ${out}/index.html: it has uncommitted changes`],
    ['edited stale asset', dir => writeFile(join(dir, out, '_astro/old.js'), 'edited'),
      `refusing to remove ${out}/_astro/old.js: it has uncommitted changes`],
    ['index-only edit', async dir => {
      await writeFile(join(dir, out, 'index.html'), 'edited')
      git(dir, ['add', `${out}/index.html`])
      await writeFile(join(dir, out, 'index.html'), 'EN 1')
    }, `refusing to replace ${out}/index.html: it has uncommitted changes`],
    ['executable bit', dir => chmod(join(dir, out, 'fonts/a.txt'), 0o755),
      `refusing to replace ${out}/fonts/a.txt: it has uncommitted changes`],
    ['untracked destination', dir => writeFile(join(dir, out, '_astro/new.js'), 'other'),
      `refusing to replace ${out}/_astro/new.js: it is not committed`],
    ['two dirty files', async dir => {
      await writeFile(join(dir, out, 'index.html'), 'edited')
      await writeFile(join(dir, out, '_astro/old.js'), 'edited')
    }, `refusing to replace ${out}/index.html: it has uncommitted changes`,
    `refusing to remove ${out}/_astro/old.js: it has uncommitted changes`],
  ]
  for (const [name, edit, ...lines] of cases) {
    await t.test(name, async t => {
      const dir = await fixture(t)
      await edit(dir)
      await assertPlanningRefusal(dir, ...lines)
    })
  }
})

test('publish refuses a path whose index is unmerged', async t => {
  const dir = await fixture(t)
  const trees = []
  for (const bytes of ['ours', 'theirs']) {
    await writeFile(join(dir, out, 'index.html'), bytes)
    git(dir, ['add', `${out}/index.html`])
    trees.push(git(dir, ['write-tree']).toString().trim())
  }
  git(dir, ['read-tree', trees[0]])
  git(dir, ['read-tree', '-i', '-m', 'HEAD', ...trees])
  assert.equal(git(dir, ['ls-files', '-u', '--', `${out}/index.html`]).toString().trim().split('\n').length, 3)
  await writeFile(join(dir, out, 'index.html'), 'EN 1')
  await assertPlanningRefusal(dir, `refusing to replace ${out}/index.html: it has uncommitted changes`)
})

test('publish replaces committed output, creates nested assets and skips an identical retry', async t => {
  const dir = await fixture(t)
  const output = new Map(staged).set('_astro/chunks/b.js', Buffer.alloc(0))
  const shared = join(dir, out, '_astro/shared.css')
  const { ino } = await lstat(shared)
  const umask = process.umask(0o022)
  let kept
  try {
    kept = await publish(dir, output)
  } finally {
    process.umask(umask)
  }
  assert.equal(kept, await keptDirectory(dir))
  assert.equal((await lstat(join(dir, kept))).mode & 0o777, 0o700)
  const originals = new Map(Object.entries(published).filter(([path]) => path !== '_astro/shared.css')
    .map(([path, bytes]) => [path, Buffer.from(bytes)]))
  assert.deepEqual(await inventory(join(dir, kept, out)), originals)
  assert.deepEqual(await inventory(join(dir, out)), output)
  assert.equal((await lstat(shared)).ino, ino)
  assert.deepEqual(await pending(dir), [])

  const entries = await areaEntries(dir)
  const page = join(dir, out, 'index.html')
  const before = await lstat(page)
  assert.equal(await publish(dir, output), null)
  assert.equal((await lstat(page)).ino, before.ino)
  assert.deepEqual(await areaEntries(dir), entries)
})

test('an unchanged publish and a create-only publish leave no recovery entries', async t => {
  const dir = await fixture(t)
  const output = await inventory(join(dir, out))
  let checks = 0
  assert.equal(await publish(dir, output, { beforeFinalCheck: async () => { checks++ } }), null)
  assert.equal(checks, 1)
  await assert.rejects(lstat(join(dir, area)), { code: 'ENOENT' })

  output.set('_astro/chunks/empty.js', Buffer.alloc(0))
  assert.equal(await publish(dir, output), null)
  assert.deepEqual(await inventory(join(dir, out)), output)
  assert.deepEqual(await areaEntries(dir), [])
})

test('an unchanged publish checks for edits without creating recovery entries', async t => {
  const dir = await fixture(t)
  const output = await inventory(join(dir, out))
  const page = join(dir, out, 'index.html')
  let checks = 0
  const beforeFinalCheck = async () => {
    checks++
    await writeFile(page, 'edited')
  }
  await assert.rejects(publish(dir, output, { beforeFinalCheck }), {
    message: `the output changed during publish; rerun the build:\nChanged: ${out}/index.html`,
  })
  assert.equal(checks, 1)
  assert.equal(await readFile(page, 'utf8'), 'edited')
  assert.deepEqual(await areaEntries(dir), [])
})

test('a publish checks for edits after installing output and reports its kept files', async t => {
  const dir = await fixture(t)
  const page = join(dir, out, 'ko/index.html')
  let checks = 0
  const beforeFinalCheck = async () => {
    checks++
    assert.deepEqual(await inventory(join(dir, out)), staged)
    await writeFile(page, 'edited')
  }
  const kept = await assertKeptError(dir, publish(dir, staged, { beforeFinalCheck }), message => {
    assert.equal(message, `the output changed during publish; rerun the build:\nChanged: ${out}/ko/index.html`)
  })
  assert.equal(checks, 1)
  assert.equal(await readFile(page, 'utf8'), 'edited')
  assert.equal(await readFile(join(dir, kept, out, 'ko/index.html'), 'utf8'), 'KO 1')
})

test('publish hashes raw bytes in a SHA-256 repository with a tab and newline in the filename', async t => {
  const probe = await temporary(t)
  try {
    git(probe, ['init', '--object-format=sha256'])
  } catch {
    t.skip('Git without SHA-256 object support')
    return
  }
  const dir = await fixture(t, ['--object-format=sha256'])
  const path = '_astro/tab\tline\n.js'
  await writeFile(join(dir, out, path), 'old')
  git(dir, ['add', '--', `${out}/${path}`])
  git(dir, ['commit', '-q', '-m', 'unusual filename'])
  const output = new Map(staged).set(path, Buffer.from('new'))
  assert.equal(await publish(dir, output), await keptDirectory(dir))
  assert.deepEqual(await inventory(join(dir, out)), output)
})

test('publish refuses to remove a stale asset with uncommitted edits', async t => {
  const dir = await fixture(t)
  await writeFile(join(dir, out, '_astro/old.js'), 'edited')
  await assertPlanningRefusal(dir, `refusing to remove ${out}/_astro/old.js: it has uncommitted changes`)
})

test('publish refuses non-regular replacements and removals discovered during planning', async t => {
  const dir = await fixture(t)
  for (const path of ['index.html', '_astro/old.js']) {
    await unlink(join(dir, out, path))
    await mkdir(join(dir, out, path))
  }
  await assertPlanningRefusal(dir, `refusing to replace ${out}/index.html: it is not a regular file`,
    `refusing to remove ${out}/_astro/old.js: it is not a regular file`)
  for (const path of ['index.html', '_astro/old.js']) assert.ok((await lstat(join(dir, out, path))).isDirectory())
})

test('publish restores a stale asset edited immediately before take', async t => {
  const dir = await fixture(t)
  const stale = join(dir, out, '_astro/old.js')
  const take = async (path, saved) => {
    if (path === stale) await writeFile(path, 'edited')
    await rename(path, saved)
  }
  const kept = await assertKeptError(dir, publish(dir, staged, { take }),
    changedDuringPublish(dir, 'remove', '_astro/old.js'))
  assert.deepEqual(await inventory(join(dir, out)), new Map(staged).set('_astro/old.js', Buffer.from('edited')))
  assert.equal(await readFile(join(dir, kept, out, '_astro/old.js'), 'utf8'), 'edited')
})

test('publish puts back a copy, so a later write to the path leaves the kept file intact', async t => {
  const dir = await fixture(t)
  const stale = join(dir, out, '_astro/old.js')
  const take = async (path, saved) => {
    if (path === stale) await writeFile(path, 'edited')
    await rename(path, saved)
  }
  const kept = await assertKeptError(dir, publish(dir, staged, { take }),
    changedDuringPublish(dir, 'remove', '_astro/old.js'))
  const retained = join(dir, kept, out, '_astro/old.js')
  const liveInfo = await lstat(stale)
  const keptInfo = await lstat(retained)
  assert.notEqual(liveInfo.ino, keptInfo.ino)
  assert.equal(liveInfo.mode, keptInfo.mode)
  await writeFile(stale, 'later')
  assert.equal(await readFile(retained, 'utf8'), 'edited')
  assert.equal(await readFile(stale, 'utf8'), 'later')
})

test('publish retains a taken edit when a newer file occupies the original path', async t => {
  const dir = await fixture(t)
  const stale = join(dir, out, '_astro/old.js')
  const take = async (path, saved) => {
    await rename(path, saved)
    if (path === stale) {
      await writeFile(saved, 'edited', { flag: 'a' })
      await writeFile(path, 'newer')
    }
  }
  const kept = await assertKeptError(dir, publish(dir, staged, { take }),
    changedDuringPublish(dir, 'remove', '_astro/old.js'))
  const retained = join(dir, kept, out, '_astro/old.js')
  assert.equal(await readFile(retained, 'utf8'), 'old assetedited')
  const current = await inventory(join(dir, out))
  assert.deepEqual(current, new Map(staged).set('_astro/old.js', Buffer.from('newer')))
  await assert.rejects(publish(dir, staged), {
    message: `refusing to remove ${out}/_astro/old.js: it has uncommitted changes\nCommit or restore these files, then rebuild.`,
  })
  assert.deepEqual(await inventory(join(dir, out)), current)
  assert.equal(await readFile(retained, 'utf8'), 'old assetedited')
})

test('publish restores an edit to the English page and leaves the Korean page alone', async t => {
  const dir = await fixture(t)
  const take = async (path, saved) => {
    if (path === join(dir, out, 'index.html')) await writeFile(path, 'edited')
    await rename(path, saved)
  }
  const kept = await assertKeptError(dir, publish(dir, staged, { take }),
    changedDuringPublish(dir, 'replace', 'index.html'))
  assert.equal(await readFile(join(dir, out, 'index.html'), 'utf8'), 'edited')
  assert.equal(await readFile(join(dir, kept, out, 'index.html'), 'utf8'), 'edited')
  assert.equal(await readFile(join(dir, out, 'ko/index.html'), 'utf8'), 'KO 1')
})

test('publish leaves readable, indexed and unreadable strays intact', async t => {
  for (const [path, locked, indexed] of [
    ['_astro/stray [한글].txt'],
    ['_astro/added.js', null, true],
    ['_astro/private.txt', '_astro/private.txt'],
    ['_astro/locked/keep.txt', '_astro/locked'],
  ]) {
    await t.test(path, async t => {
      if (locked && process.getuid?.() === 0) return t.skip('root can read mode 000 files and directories')
      const dir = await fixture(t)
      const target = join(dir, out, path)
      const subject = join(dir, out, locked ?? path)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, 'stray')
      if (indexed) git(dir, ['add', '--', `${out}/${path}`])
      const originalMode = (await lstat(subject)).mode & 0o777
      if (locked) await chmod(subject, 0o000)
      try {
        assert.equal(await publish(dir, staged), await keptDirectory(dir))
        assert.equal((await lstat(subject)).mode & 0o777, locked ? 0o000 : originalMode)
      } finally {
        if (locked) await chmod(subject, originalMode)
      }
      assert.equal(await readFile(target, 'utf8'), 'stray')
      assert.deepEqual(await inventory(join(dir, out)), new Map(staged).set(path, Buffer.from('stray')))
      assert.deepEqual(await pending(dir), [])
    })
  }
})

test('publish leaves host files outside the managed paths in place', async t => {
  const dir = await fixture(t)
  const assets = join(dir, out, 'assets/img')
  const nojekyll = join(dir, out, '.nojekyll')
  await mkdir(assets, { recursive: true })
  await writeFile(nojekyll, '')
  await writeFile(join(assets, 'host.webp'), 'host image')
  git(dir, ['add', '--', `${out}/.nojekyll`, `${out}/assets`])
  git(dir, ['commit', '-q', '-m', 'host files'])
  await writeFile(join(assets, 'draft.webp'), 'draft')
  await symlink('host.webp', join(assets, 'alias.webp'))

  const kept = await publish(dir, staged)
  assert.equal(kept, await keptDirectory(dir))
  assert.equal(await readFile(nojekyll, 'utf8'), '')
  assert.equal(await readFile(join(assets, 'host.webp'), 'utf8'), 'host image')
  assert.equal(await readFile(join(assets, 'draft.webp'), 'utf8'), 'draft')
  assert.ok((await lstat(join(assets, 'alias.webp'))).isSymbolicLink())
  assert.equal(await readlink(join(assets, 'alias.webp')), 'host.webp')
  const recovery = join(dir, kept)
  const retained = (await readdir(recovery, { recursive: true, withFileTypes: true }))
    .filter(entry => !entry.isDirectory())
    .map(entry => relative(recovery, join(entry.parentPath, entry.name)))
    .sort()
  assert.deepEqual(retained, [`${out}/_astro/old.js`, `${out}/fonts/a.txt`, `${out}/index.html`, `${out}/ko/index.html`])
  git(dir, ['diff', '--quiet', 'HEAD', '--', `${out}/.nojekyll`, `${out}/assets`])
})

test('publish refuses invalid output-tree entries before moving anything', async t => {
  const cases = [
    ['symlink to a file', dir => symlink('old.js', join(dir, out, '_astro/link.js')),
      `Expected regular output file or directory: ${out}/_astro/link.js`],
    ['symlink to a directory', async (dir, t) => {
      await symlink(await temporary(t), join(dir, out, 'fonts/dir-link'))
    }, `Expected regular output file or directory: ${out}/fonts/dir-link`],
    ['nested checkout', dir => git(dir, ['init', '-q', `${out}/ko`]), `Git metadata in output: ${out}/ko/.git`],
    ['nested checkout in the output folder', dir => git(dir, ['init', '-q', out]),
      `Git metadata in output: ${out}/.git`],
    ['gitfile', async dir => {
      const path = join(dir, out, '_astro/sub')
      await mkdir(path)
      await writeFile(join(path, '.git'), 'gitdir: somewhere')
    }, `Git metadata in output: ${out}/_astro/sub/.git`],
    ['symlink with a non-UTF-8 name', dir => {
      const path = Buffer.concat([Buffer.from(join(dir, out, '_astro') + '/'), Buffer.from([0xff]), Buffer.from('.js')])
      return symlink('old.js', path)
    }, new RegExp(`^Expected regular output file or directory: ${out}/_astro/`)],
  ]
  for (const [name, arrange, message] of cases) {
    await t.test(name, async t => {
      const dir = await fixture(t)
      await arrange(dir, t)
      await assert.rejects(publish(dir, staged), { message })
      for (const path of ['index.html', 'ko/index.html', 'fonts/a.txt', '_astro/old.js']) {
        assert.equal(await readFile(join(dir, out, path), 'utf8'), published[path])
      }
      assert.deepEqual(await areaEntries(dir), [])
    })
  }
})

test('publish refuses a folder it cannot list that holds published or committed files', async t => {
  const cases = [
    {
      name: 'nested checkout beside a published page',
      folder: `${out}/ko`,
      arrange: dir => git(dir, ['init', '-q', `${out}/ko`]),
    },
    {
      name: 'link beside published assets',
      folder: `${out}/_astro`,
      entry: 'link.js',
      arrange: dir => symlink('old.js', join(dir, out, '_astro/link.js')),
    },
    {
      name: 'nested checkout beside a committed file only',
      folder: `${out}/_astro/chunks`,
      arrange: async dir => {
        await mkdir(join(dir, out, '_astro/chunks'))
        await writeFile(join(dir, out, '_astro/chunks/gone.js'), 'gone')
        git(dir, ['add', '--', `${out}/_astro/chunks/gone.js`])
        git(dir, ['commit', '-q', '-m', 'chunk'])
        git(dir, ['init', '-q', `${out}/_astro/chunks`])
      },
      check: async dir => assert.equal(await readFile(join(dir, out, '_astro/chunks/gone.js'), 'utf8'), 'gone'),
    },
    {
      name: 'nested checkout beside a new published file only',
      folder: `${out}/_astro/chunks`,
      arrange: dir => git(dir, ['init', '-q', `${out}/_astro/chunks`]),
      output: new Map(staged).set('_astro/chunks/new.js', Buffer.from('new chunk')),
    },
    {
      name: 'nested checkout beside a committed file with a non-UTF-8 name',
      folder: `${out}/_astro/chunks`,
      arrange: async dir => {
        await mkdir(join(dir, out, '_astro/chunks'))
        const path = Buffer.concat([Buffer.from(join(dir, out, '_astro/chunks') + '/'), Buffer.from([0xff]), Buffer.from('.js')])
        await writeFile(path, 'gone')
        git(dir, ['add', '-A'])
        git(dir, ['commit', '-q', '-m', 'raw chunk'])
        git(dir, ['init', '-q', `${out}/_astro/chunks`])
      },
      check: async dir => {
        const path = Buffer.concat([Buffer.from(join(dir, out, '_astro/chunks') + '/'), Buffer.from([0xff]), Buffer.from('.js')])
        assert.equal(await readFile(path, 'utf8'), 'gone')
      },
    },
    {
      name: 'link in a folder that can be listed but not entered',
      folder: `${out}/ko`,
      mode: 0o600,
      entry: 'link.html',
      arrange: dir => symlink('index.html', join(dir, out, 'ko/link.html')),
      expected: { code: 'EACCES', syscall: 'lstat' },
    },
    {
      name: 'nested checkout in the output folder',
      folder: out,
      arrange: dir => git(dir, ['init', '-q', out]),
    },
    {
      name: 'output folder that can be neither listed nor entered',
      folder: out,
      mode: 0o000,
      arrange: dir => git(dir, ['init', '-q', out]),
      expected: { code: 'EACCES', syscall: 'lstat' },
    },
  ]
  for (const { name, folder, mode = 0o300, entry = '.git', arrange, output = staged, check,
    expected = { message: `refusing to publish: cannot list ${folder} (EACCES), which holds published or committed files` },
  } of cases) {
    await t.test(name, async t => {
      if (process.getuid?.() === 0) return t.skip('root can list and enter any directory')
      const dir = await fixture(t)
      await arrange(dir)
      await chmod(join(dir, folder), mode)
      try {
        await assert.rejects(publish(dir, output), expected)
      } finally {
        await chmod(join(dir, folder), 0o755)
      }
      for (const [path, bytes] of Object.entries(published)) {
        assert.equal(await readFile(join(dir, out, path), 'utf8'), bytes)
      }
      for (const path of output.keys()) {
        if (!Object.hasOwn(published, path)) await assert.rejects(lstat(join(dir, out, path)), { code: 'ENOENT' })
      }
      assert.deepEqual(await areaEntries(dir), [])
      const info = await lstat(join(dir, folder, entry))
      assert.ok(entry === '.git' ? info.isDirectory() : info.isSymbolicLink())
      await check?.(dir)
    })
  }
})

test('publish refuses a .git entry it can see in a folder it cannot enter', async t => {
  if (process.getuid?.() === 0) return t.skip('root can list and enter any directory')
  const dir = await fixture(t)
  git(dir, ['init', '-q', `${out}/_astro/private`])
  const folder = join(dir, out, '_astro/private')
  await chmod(folder, 0o600)
  try {
    await assert.rejects(publish(dir, staged), { message: `Git metadata in output: ${out}/_astro/private/.git` })
  } finally {
    await chmod(folder, 0o755)
  }
  for (const [path, bytes] of Object.entries(published)) {
    assert.equal(await readFile(join(dir, out, path), 'utf8'), bytes)
  }
  await assert.rejects(lstat(join(dir, out, '_astro/new.js')), { code: 'ENOENT' })
  assert.deepEqual(await areaEntries(dir), [])
  assert.ok((await lstat(join(folder, '.git'))).isDirectory())
})

test('publish proceeds past a folder it cannot list that holds no published or committed file', async t => {
  if (process.getuid?.() === 0) return t.skip('root can list and enter any directory')
  const dir = await fixture(t)
  const folder = join(dir, out, '_astro/new')
  await mkdir(folder)
  await writeFile(join(folder, 'keep.txt'), 'stray')
  await chmod(folder, 0o300)
  try {
    assert.equal(await publish(dir, staged), await keptDirectory(dir))
    assert.equal((await lstat(folder)).mode & 0o777, 0o300)
  } finally {
    await chmod(folder, 0o755)
  }
  assert.equal(await readFile(join(folder, 'keep.txt'), 'utf8'), 'stray')
  assert.deepEqual(await inventory(join(dir, out)), new Map(staged).set('_astro/new/keep.txt', Buffer.from('stray')))
  assert.deepEqual(await pending(dir), [])
})

test('publish refuses symlink and file ancestors before moving anything', async t => {
  await t.test('symlink to an outside directory', async t => {
    const dir = await fixture(t)
    const outside = await temporary(t)
    await writeFile(join(outside, 'new.js'), 'outside')
    await rename(join(dir, out, '_astro'), join(dir, 'saved-astro'))
    await symlink(outside, join(dir, out, '_astro'))
    await assert.rejects(publish(dir, staged), {
      message: 'Expected directory: ' + join(dir, out, '_astro'),
    })
    assert.ok((await lstat(join(dir, out, '_astro'))).isSymbolicLink())
    assert.deepEqual(await readdir(outside), ['new.js'])
    assert.equal(await readFile(join(outside, 'new.js'), 'utf8'), 'outside')
    assert.equal(await readFile(join(dir, out, 'index.html'), 'utf8'), 'EN 1')
    assert.equal(await readFile(join(dir, out, 'ko/index.html'), 'utf8'), 'KO 1')
    assert.equal(await readFile(join(dir, out, 'fonts/a.txt'), 'utf8'), 'font 1')
    assert.equal(await readFile(join(dir, 'saved-astro/old.js'), 'utf8'), 'old asset')
    assert.deepEqual(await areaEntries(dir), [])
  })
  await t.test('regular file in place of a directory', async t => {
    const dir = await fixture(t)
    await rename(join(dir, out, 'ko'), join(dir, 'saved-ko'))
    await writeFile(join(dir, out, 'ko'), 'stray')
    const before = await inventory(join(dir, out))
    await assert.rejects(publish(dir, staged), { message: 'Expected directory: ' + join(dir, out, 'ko') })
    assert.deepEqual(await inventory(join(dir, out)), before)
    assert.deepEqual(await areaEntries(dir), [])
    assert.equal(await readFile(join(dir, out, 'ko'), 'utf8'), 'stray')
  })
  await t.test('symlink in place of the output folder', async t => {
    const dir = await fixture(t)
    const outside = join(await temporary(t), out)
    await rename(join(dir, out), outside)
    await symlink(outside, join(dir, out))
    await assert.rejects(publish(dir, staged), { message: 'Expected directory: ' + join(dir, out) })
    assert.ok((await lstat(join(dir, out))).isSymbolicLink())
    assert.equal(await readFile(join(outside, 'index.html'), 'utf8'), 'EN 1')
    assert.equal(await readFile(join(outside, 'ko/index.html'), 'utf8'), 'KO 1')
    assert.deepEqual(await areaEntries(dir), [])
  })
})

test('publish reports an interrupted run and its matching recovery directory', async t => {
  const dir = await fixture(t)
  const interrupted = `${area}/publish-abc123`
  const kept = `${area}/replaced-abc123`
  const message = `refusing to publish: an earlier publish left ${interrupted}; restore or remove it by hand`
  const before = await inventory(join(dir, out))
  await mkdir(join(dir, interrupted), { recursive: true })
  await assert.rejects(publish(dir, staged), { message })
  await mkdir(join(dir, kept))
  await writeFile(join(dir, kept, 'index.html'), 'retained')
  await assert.rejects(publish(dir, staged), { message: `${message}; the files it moved are in ${kept}` })
  assert.deepEqual(await inventory(join(dir, out)), before)
  assert.equal(await readFile(join(dir, kept, 'index.html'), 'utf8'), 'retained')
  assert.deepEqual(await pending(dir), ['publish-abc123'])
})

test('publish refuses to install a new asset over a file that appeared after planning', async t => {
  const dir = await fixture(t)
  const take = async (path, saved) => {
    if (path === join(dir, out, 'fonts/a.txt')) await writeFile(join(dir, out, '_astro/new.js'), 'other')
    await rename(path, saved)
  }
  const kept = await assertKeptError(dir, publish(dir, staged, { take }), message => {
    assert.equal(message, `refusing to install ${out}/_astro/new.js: a file appeared there during publish`)
  })
  assert.equal(await readFile(join(dir, out, '_astro/new.js'), 'utf8'), 'other')
  assert.equal(await readFile(join(dir, out, 'index.html'), 'utf8'), 'EN 1')
  assert.equal(await readFile(join(dir, kept, out, 'fonts/a.txt'), 'utf8'), 'font 1')
})

test('publish preserves both files when a save follows a take for replacement', async t => {
  const dir = await fixture(t)
  const font = join(dir, out, 'fonts/a.txt')
  const take = async (path, saved) => {
    await rename(path, saved)
    if (path === font) {
      await writeFile(path, 'newer')
    }
  }
  const before = await inventory(join(dir, out))
  const kept = await assertKeptError(dir, publish(dir, staged, { take }), (message, kept) => {
    assert.equal(message, `refusing to replace ${out}/fonts/a.txt: a file appeared there during publish; the committed file is at ${join(dir, kept, out, 'fonts/a.txt')}`)
  })
  assert.equal(await readFile(join(dir, kept, out, 'fonts/a.txt'), 'utf8'), 'font 1')
  assert.deepEqual(await inventory(join(dir, out)), before.set('fonts/a.txt', Buffer.from('newer')))
})

test('publish reports link failures and keeps any taken original', async t => {
  for (const [action, path] of [['replace', 'fonts/a.txt'], ['install', '_astro/new.js']]) {
    await t.test(action, async t => {
      const dir = await fixture(t)
      const take = async (target, saved) => {
        const names = await pending(dir)
        assert.equal(names.length, 1)
        await rename(target, saved)
        await unlink(join(dir, area, names[0], 'new', out, path))
      }
      const current = await inventory(join(dir, out))
      const kept = await assertKeptError(dir, publish(dir, staged, { take }), (message, kept) => {
        assert.ok(message.startsWith(`refusing to ${action} ${out}/${path}: ENOENT:`), message)
        if (action === 'replace') assert.ok(message.endsWith(`; the committed file is at ${join(dir, kept, out, path)}`))
      })
      assert.equal(await readFile(join(dir, kept, out, 'fonts/a.txt'), 'utf8'), 'font 1')
      if (action === 'replace') {
        current.delete(path)
      } else {
        current.set('fonts/a.txt', staged.get('fonts/a.txt'))
      }
      assert.deepEqual(await inventory(join(dir, out)), current)
    })
  }
})

test('publish checks staged and tracked paths and keeps a late stray', async t => {
  for (const [path, difference] of [
    ['_astro/shared.css', 'Changed'],
    ['_astro/old.js', 'Extra'],
    ['_astro/new.js', 'Missing'],
    ['_astro/late.js', null],
  ]) {
    await t.test(path, async t => {
      const dir = await fixture(t)
      const trigger = join(dir, out, difference === 'Changed' ? 'index.html' : '_astro/old.js')
      const target = join(dir, out, path)
      const take = async (path, saved) => {
        await rename(path, saved)
        if (path === trigger) {
          if (difference === 'Missing') await unlink(target)
          else await writeFile(target, 'edited')
        }
      }
      const attempt = publish(dir, staged, { take })
      if (difference) {
        await assertKeptError(dir, attempt, message => {
          assert.equal(message, `the output changed during publish; rerun the build:\n${difference}: ${out}/${path}`)
        })
      } else {
        assert.equal(await attempt, await keptDirectory(dir))
        assert.deepEqual(await inventory(join(dir, out)), new Map(staged).set(path, Buffer.from('edited')))
      }
      if (difference === 'Missing') await assert.rejects(lstat(target), { code: 'ENOENT' })
      else assert.equal(await readFile(target, 'utf8'), 'edited')
      assert.deepEqual(await pending(dir), [])
    })
  }
})

test('publish refuses to recreate a tracked or indexed file deleted before planning', async t => {
  for (const [name, path, remove] of [
    ['staged deletion', 'index.html', dir => git(dir, ['rm', '-q', '--', `${out}/index.html`])],
    ['unstaged deletion', 'index.html', dir => unlink(join(dir, out, 'index.html'))],
    ['deleted index addition', '_astro/new.js', async dir => {
      const target = join(dir, out, '_astro/new.js')
      await writeFile(target, 'added')
      git(dir, ['add', '--', `${out}/_astro/new.js`])
      await unlink(target)
    }],
  ]) {
    await t.test(name, async t => {
      const dir = await fixture(t)
      await remove(dir)
      await assertPlanningRefusal(dir, `refusing to replace ${out}/${path}: it has uncommitted changes`)
      await assert.rejects(lstat(join(dir, out, path)), { code: 'ENOENT' })
    })
  }
})

test('publish proceeds when a removal disappears before the take', async t => {
  const dir = await fixture(t)
  const vanished = join(dir, out, '_astro/old.js')
  const output = await inventory(join(dir, out))
  output.delete('_astro/old.js')
  const take = async (path, saved) => {
    if (path === vanished) await unlink(path)
    await rename(path, saved)
  }
  assert.equal(await publish(dir, output, { take }), null)
  assert.deepEqual(await inventory(join(dir, out)), output)
  assert.deepEqual(await areaEntries(dir), [])
})

test('publish refuses to recreate a replacement that disappears before the take', async t => {
  const dir = await fixture(t)
  const vanished = join(dir, out, 'fonts/a.txt')
  const take = async (path, saved) => {
    if (path === vanished) await unlink(path)
    await rename(path, saved)
  }
  const current = await inventory(join(dir, out))
  await assert.rejects(publish(dir, staged, { take }), {
    message: `refusing to replace ${out}/fonts/a.txt: it changed during publish`,
  })
  current.delete('fonts/a.txt')
  assert.deepEqual(await inventory(join(dir, out)), current)
  await assert.rejects(lstat(vanished), { code: 'ENOENT' })
  assert.deepEqual(await areaEntries(dir), [])
})

test('writes through descriptors held open during publish land in the kept originals', async t => {
  for (const [action, path, alreadyOpen] of [
    ['remove', '_astro/old.js', false],
    ['replace', 'index.html', false],
    ['remove', '_astro/old.js', true],
  ]) {
    await t.test(`${action} with a descriptor opened ${alreadyOpen ? 'before' : 'during'} publish`, async t => {
      const dir = await fixture(t)
      const target = join(dir, out, path)
      let handle
      let kept
      const take = async (file, saved) => {
        if (file === target && !handle) handle = await open(file, 'r+')
        await rename(file, saved)
      }
      try {
        if (alreadyOpen) handle = await open(target, 'r+')
        kept = await publish(dir, staged, { take })
        assert.equal(kept, await keptDirectory(dir))
        await handle.write('late edit', 0)
      } finally {
        await handle?.close()
      }
      assert.ok((await readFile(join(dir, kept, out, path), 'utf8')).startsWith('late edit'))
      if (action === 'remove') await assert.rejects(lstat(target), { code: 'ENOENT' })
      else assert.deepEqual(await readFile(target), staged.get(path))
      assert.deepEqual(await pending(dir), [])
    })
  }
})

test('publish propagates a failed take and can retry after the cause clears', async t => {
  const dir = await fixture(t)
  const current = await inventory(join(dir, out))
  const error = Object.assign(new Error('permission denied'), { code: 'EACCES' })
  await assert.rejects(publish(dir, staged, { take: async () => { throw error } }), actual => actual === error)
  assert.deepEqual(await inventory(join(dir, out)), current)
  assert.deepEqual(await areaEntries(dir), [])
  assert.equal(await publish(dir, staged), await keptDirectory(dir))
  assert.deepEqual(await inventory(join(dir, out)), staged)
})

test('publish restores a taken file when verifying its bytes fails', async t => {
  if (process.getuid?.() === 0) {
    t.skip('root can read mode 000 files')
    return
  }
  const dir = await fixture(t)
  const font = join(dir, out, 'fonts/a.txt')
  const take = async (path, saved) => {
    await rename(path, saved)
    if (path === font) await chmod(saved, 0o000)
  }
  try {
    const kept = await assertKeptError(dir, publish(dir, staged, { take }), (message, kept) => {
      const [reason, location] = message.split('; its bytes are at ')
      assert.match(reason, new RegExp(String.raw`^refusing to replace ${out}/fonts/a\.txt: it changed during publish \(EACCES.*\)$`))
      assert.equal(location, join(dir, kept, out, 'fonts/a.txt'))
    })
    assert.equal((await lstat(font)).mode & 0o777, 0o000)
    assert.equal((await lstat(join(dir, kept, out, 'fonts/a.txt'))).mode & 0o777, 0o000)
  } finally {
    await chmod(font, 0o644)
  }
  assert.equal(await readFile(join(dir, out, 'index.html'), 'utf8'), 'EN 1')
  assert.deepEqual(await pending(dir), [])
})

test('publish refuses to write outside a Git repository', async t => {
  const dir = await temporary(t)
  setEnv(t, 'GIT_CEILING_DIRECTORIES', dirname(dir))
  await mkdir(join(dir, out))
  await writeFile(join(dir, out, 'index.html'), 'EN 1')
  const current = await inventory(join(dir, out))
  await assert.rejects(publish(dir, staged), { message: /^refusing to publish: cannot read the last commit: .+/ })
  assert.deepEqual(await inventory(join(dir, out)), current)
  assert.deepEqual(await pending(dir), [])
})

test('publish uses the real index despite an inherited GIT_INDEX_FILE', async t => {
  const dir = await fixture(t)
  await writeFile(join(dir, out, 'index.html'), 'edited')
  git(dir, ['add', `${out}/index.html`])
  await writeFile(join(dir, out, 'index.html'), 'EN 1')
  const alternate = join(await temporary(t), 'index')
  git(dir, ['read-tree', 'HEAD'], { ...fixtureGitEnv(), GIT_INDEX_FILE: alternate })
  setEnv(t, 'GIT_INDEX_FILE', alternate)
  await assertPlanningRefusal(dir, `refusing to replace ${out}/index.html: it has uncommitted changes`)
})

test('publish ignores an inherited case-insensitive Git pathspec setting', async t => {
  const dir = await fixture(t)
  setEnv(t, 'GIT_ICASE_PATHSPECS', '1')
  assert.equal(await publish(dir, staged), await keptDirectory(dir))
  assert.deepEqual(await inventory(join(dir, out)), staged)
  assert.deepEqual(await pending(dir), [])
})

test('fixture Git ignores inherited repository paths', async t => {
  const dir = await fixture(t)
  const elsewhere = await temporary(t)
  setEnv(t, 'GIT_DIR', join(elsewhere, '.git'))
  setEnv(t, 'GIT_WORK_TREE', elsewhere)
  setEnv(t, 'GIT_INDEX_FILE', join(elsewhere, 'index'))
  assert.equal(git(dir, ['rev-parse', '--show-toplevel']).toString().trim(), await realpath(dir))
})

test('publish never treats a lossy Git filename as its UTF-8 alias', async t => {
  const dir = await fixture(t)
  const raw = Buffer.concat([Buffer.from(join(dir, out, '_astro/a')), Buffer.from([0xff]), Buffer.from('.js')])
  const alias = '_astro/a�.js'
  await writeFile(raw, 'same')
  git(dir, ['add', '-A'])
  git(dir, ['commit', '-q', '-m', 'invalid UTF-8 filename'])
  await writeFile(join(dir, out, alias), 'same')
  assert.equal(await publish(dir, staged), await keptDirectory(dir))
  assert.equal(await readFile(raw, 'utf8'), 'same')
  assert.deepEqual(await inventory(join(dir, out)), new Map(staged).set(alias, Buffer.from('same')))
  assert.deepEqual(await pending(dir), [])
})
