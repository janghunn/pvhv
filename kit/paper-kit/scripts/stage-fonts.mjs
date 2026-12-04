import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'

const source = new URL('../../assets/fonts/', import.meta.url)
const publicFonts = new URL('../public/fonts/', import.meta.url)
const generated = new URL('../.generated/', import.meta.url)
const names = [
  'Geist-Variable.woff2', 'GeistMono-Variable.woff2', 'SCDream4.otf', 'SCDream6.otf',
  'LICENSE-S-Core-Dream.txt', 'LICENSE-S-Core-Dream.png', 'OFL-Geist.txt',
]
const sums = await readFile(new URL('SHA256SUMS', source), 'utf8')
const expected = new Map(sums.trim().split('\n').map(line => {
  const match = /^([a-f0-9]{64})  ([\w.-]+)$/.exec(line)
  if (!match) throw new Error('Invalid font SHA256SUMS entry')
  return [match[2], match[1]]
}))
if (expected.size !== names.length) throw new Error('Unexpected font SHA256SUMS entries')

// Validate the entire set before publishing any staged file.
const files = await Promise.all(names.map(async name => {
  const bytes = await readFile(new URL(name, source))
  if (createHash('sha256').update(bytes).digest('hex') !== expected.get(name)) {
    throw new Error(`Font checksum mismatch: ${name}`)
  }
  return [name, bytes]
}))
const css = await readFile(new URL('../../dist/fonts.css', import.meta.url), 'utf8')
await Promise.all([mkdir(publicFonts, { recursive: true }), mkdir(generated, { recursive: true })])

async function publish(directory, name, bytes) {
  const temporary = new URL(`.${name}.${randomUUID()}.tmp`, generated)
  try {
    await writeFile(temporary, bytes, { flag: 'wx' })
    await rename(temporary, new URL(name, directory))
  } finally {
    await rm(temporary, { force: true })
  }
}

for (const [name, bytes] of files) await publish(publicFonts, name, bytes)
await publish(publicFonts, 'SHA256SUMS', sums)
await publish(generated, 'fonts.css', css.replaceAll('../assets/fonts/', '/fonts/'))
