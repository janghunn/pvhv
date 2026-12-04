import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { cleanStagedFonts, differences, inventory, publish, validateStaging } from '../build.mjs'
import { root } from '../vendor.mjs'

const assets = join(root, 'kit/assets')

async function staging(t) {
  const stage = await mkdtemp(join(tmpdir(), 'pvhv-stage-test-'))
  t.after(() => rm(stage, { recursive: true, force: true }))
  await mkdir(join(stage, 'ko'))
  await mkdir(join(stage, '_astro'))
  await writeFile(join(stage, 'index.html'), '<h1>EN</h1>')
  await writeFile(join(stage, 'ko/index.html'), '<h1>KO</h1>')
  await writeFile(join(stage, '_astro/a.js'), '/* asset */')
  await writeFile(join(stage, '.paper-kit-output'), '')
  await cp(join(assets, 'fonts'), join(stage, 'fonts'), { recursive: true })
  return stage
}

test('build check compares bytes and reports changed, missing and extra files', async t => {
  const stage = await staging(t)
  const expected = await validateStaging(stage, assets)
  assert.deepEqual(differences(expected, await inventory(stage)), [])
  await writeFile(join(stage, 'index.html'), '<h1>EN</h1>\n')
  await rm(join(stage, 'ko/index.html'))
  await writeFile(join(stage, 'ko/old [한글].html'), 'stale')
  await writeFile(join(stage, 'README.md'), 'outside publishing paths')
  assert.deepEqual(differences(expected, await inventory(stage)), [
    'Changed: index.html', 'Missing: ko/index.html', 'Extra: ko/old [한글].html',
  ])
})

test('staging validation rejects changed, missing and extra files and extra fonts', async t => {
  const stage = await staging(t)
  await writeFile(join(stage, 'fonts/OFL-Geist.txt'), 'changed')
  await rm(join(stage, 'fonts/SHA256SUMS'))
  await rm(join(stage, 'ko/index.html'))
  await writeFile(join(stage, 'index.html'), '')
  await rm(join(stage, '_astro/a.js'))
  await writeFile(join(stage, 'README.md'), 'extra')
  await writeFile(join(stage, 'fonts/extra.woff2'), 'extra')
  await assert.rejects(validateStaging(stage, assets), error => {
    for (const message of ['Changed staged font: fonts/OFL-Geist.txt', 'Missing staged font: fonts/SHA256SUMS',
      'Missing or empty staged page: ko/index.html', 'Missing or empty staged page: index.html',
      'Missing staged _astro files', 'Unexpected staged file: README.md', 'Unexpected staged file: fonts/extra.woff2']) {
      assert.ok(error.message.includes(message), error.message)
    }
    return true
  })
})

test('staging rejects unexpected directories and does not follow symlinks', async t => {
  const stage = await staging(t)
  const unexpected = join(stage, 'ko/unexpected')
  await mkdir(unexpected)
  await assert.rejects(validateStaging(stage, assets), /Unexpected staged directory: ko\/unexpected/)
  await rm(unexpected, { recursive: true })
  await symlink(join(assets, 'fonts'), join(stage, '_astro/escape'))
  await assert.rejects(validateStaging(stage, assets), /Expected regular output file or directory: _astro\/escape/)
  await assert.rejects(inventory(stage), /Expected regular output file or directory: _astro\/escape/)
})

test('publishing installs staged files and removes stale managed files without changing host files', async t => {
  const stage = await staging(t)
  const expected = await validateStaging(stage, assets)
  const docs = join(stage, 'docs')
  await mkdir(join(docs, 'assets/img'), { recursive: true })
  await mkdir(join(docs, '_astro'))
  await writeFile(join(docs, 'assets/img/host.webp'), 'host image')
  await writeFile(join(docs, '.nojekyll'), '')
  await writeFile(join(docs, '_astro/stale.000.js'), 'old script')
  const previous = await inventory(docs)
  assert.ok(differences(expected, previous).includes('Extra: _astro/stale.000.js'))
  await publish(docs, expected, previous, stage)
  await publish(docs, expected, await inventory(docs), stage)
  assert.deepEqual(differences(expected, await inventory(docs)), [])
  assert.equal(await readFile(join(docs, 'assets/img/host.webp'), 'utf8'), 'host image')
  assert.equal(await readFile(join(docs, '.nojekyll'), 'utf8'), '')
  await assert.rejects(readFile(join(docs, '_astro/stale.000.js')), { code: 'ENOENT' })
})

test('staged cleanup validates all public paths before removing the known files', async t => {
  const kit = await staging(t)
  await mkdir(join(kit, 'public/fonts'), { recursive: true })
  await mkdir(join(kit, '.generated'))
  const known = join(kit, 'public/fonts/SHA256SUMS')
  const extra = join(kit, 'public/fonts/extra [한글].txt')
  const css = join(kit, '.generated/fonts.css')
  const unrelated = join(kit, '.generated/keep.txt')
  for (const file of [known, extra, css, unrelated]) await writeFile(file, 'keep')
  await assert.rejects(cleanStagedFonts(kit), /unexpected file in kit\/paper-kit\/public\/fonts:/)
  for (const file of [known, extra, css, unrelated]) assert.equal(await readFile(file, 'utf8'), 'keep')
  await rm(extra)
  await cleanStagedFonts(kit)
  await cleanStagedFonts(kit)
  for (const file of [known, css]) await assert.rejects(readFile(file), { code: 'ENOENT' })
  assert.equal(await readFile(unrelated, 'utf8'), 'keep')
})
