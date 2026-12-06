import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'
import { z } from 'astro/zod'
import { rich, richHrefs } from './rich.ts'
import { validHref } from './url.ts'

import uiEn from '../../content/ui.en.json' with { type: 'json' }
import uiKo from '../../content/ui.ko.json' with { type: 'json' }
import projectEn from '../../content/project.en.json' with { type: 'json' }
import projectKo from '../../content/project.ko.json' with { type: 'json' }
import cvEn from '../../content/cv.en.json' with { type: 'json' }
import cvKo from '../../content/cv.ko.json' with { type: 'json' }

export type Lang = 'en' | 'ko'

const text = z.string().trim().min(1).max(1500)
const id = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/)
const bibtex = z.string().min(1).max(16_000).refine(value => !/[\r\0]/.test(value), 'Use LF line endings and omit NUL')
// Vite supplies the source directory when this module is bundled for prerendering.
declare const __PAPER_KIT_PUBLIC_DIR__: string
const publicDir = realpathSync(typeof __PAPER_KIT_PUBLIC_DIR__ === 'undefined'
  ? new URL('../../public/', import.meta.url)
  : __PAPER_KIT_PUBLIC_DIR__)

const asset = (...extensions: string[]) => z.string().refine(
  value => /^\/(?:[a-z0-9][a-z0-9_-]*\/)*[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*$/.test(value) &&
    extensions.some(extension => value.endsWith('.' + extension)),
  { message: 'Expected a local media path', abort: true },
).superRefine((value, context) => {
  try {
    const actual = realpathSync(publicDir + value)
    const localPath = relative(publicDir, actual)
    if (localPath !== '..' && !localPath.startsWith('..' + sep) &&
        !isAbsolute(localPath) && statSync(actual).isFile()) return
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ELOOP') throw error
  }
  const root = process.env.PAPER_KIT_ASSET_DIR === undefined ? 'paper-kit/public' : 'PAPER_KIT_ASSET_DIR'
  context.addIssue({ code: 'custom', message: `Expected an existing file under ${root}: ${value}` })
})

const href = z.string().refine(validHref, 'Expected an absolute HTTPS URL without credentials, an anchor, or a root-relative path')
const link = z.strictObject({
  label: text,
  href,
})
const cvLink = link.extend({
  href: z.string().refine(value => validHref(value) ||
    (/^mailto:[^\s@/?#:]+@[^\s@/?#:]+\.[^\s@/?#:]+$/.test(value) && !/[,;\\\u0000-\u001f\u007f]/u.test(value)),
  'Expected an HTTPS URL without credentials, an anchor, a root-relative path, or a mailto URL with one address'),
})
const image = z.strictObject({
  src: asset('webp'),
  large: asset('webp'),
  width: z.number().int().min(1).max(4096),
  height: z.number().int().min(1).max(4096),
  alt: text,
})
const video = z.strictObject({ label: text, poster: asset('webp'), mp4: asset('mp4'), webm: asset('webm') })
const entry = z.strictObject({
  title: text, detail: text, details: z.array(text).min(1).max(4).optional(),
  date: z.string().regex(/^\d{4}(?:–\d{4}|\.(?:0[1-9]|1[0-2]) – (?:\d{4}\.(?:0[1-9]|1[0-2])|now|현재))?$/),
})
const person = z.strictObject({ id, name: text })

const ui = z.strictObject({
  site: text, home: text, navigation: text, skip: text, theme: text, fontNotice: text,
  fontLicences: text, project: text, cv: text, projectSummary: text, cvSummary: text, copyright: text.optional(),
  sections: z.strictObject({
    method: text, results: text, videos: text, viewer: text, bibtex: text,
    news: text, publications: text, education: text, experience: text, awards: text, service: text,
    about: text.optional(), software: text.optional(),
  }),
  compare: z.strictObject({ label: text, ours: text, baseline: text }),
  video: z.strictObject({ play: text, pause: text, scrub: text, failed: text, reduced: text }),
  chart: z.strictObject({ metrics: text, methods: text, method: text, higher: text, lower: text, table: text, showTable: text }),
  copy: z.strictObject({ label: text, copied: text, failed: text, region: text.optional() }),
  zoom: z.strictObject({ zoom: text, fit: text, region: text }).optional(),
  viewer: z.strictObject({
    label: text, description: text.refine(value => value.split('{size}').length === 2, 'Include one {size} placeholder'),
    load: text, loading: text, loaded: text, fallback: text,
    failed: text, retry: text, reset: text, canvas: text, instructions: text,
  }),
})

function unique(items: { id: string }[]) {
  return new Set(items.map(item => item.id)).size === items.length
}

const results = z.strictObject({
  methods: z.array(z.strictObject({
    id, label: text, series: z.number().int().min(1).max(4), ours: z.boolean(),
  })).min(2).max(4).refine(unique, 'Method IDs must be unique'),
  metrics: z.array(z.strictObject({
    id, label: text, unit: text, min: z.number(), max: z.number(),
    higherIsBetter: z.boolean(), values: z.record(id, z.number()),
  })).min(1).max(8).refine(unique, 'Metric IDs must be unique'),
}).superRefine(({ methods, metrics }, context) => {
  if (methods.filter(method => method.ours).length !== 1) {
    context.addIssue({ code: 'custom', path: ['methods'], message: 'Mark exactly one method as ours' })
  }
  for (const [index, metric] of metrics.entries()) {
    if (!Number.isFinite(metric.max - metric.min) || metric.max <= metric.min) {
      context.addIssue({ code: 'custom', path: ['metrics', index, 'max'], message: 'Expected a finite, increasing axis' })
    }
    if (Object.keys(metric.values).length !== methods.length) {
      context.addIssue({ code: 'custom', path: ['metrics', index, 'values'], message: 'Supply one value per method' })
    }
    for (const method of methods) {
      const value = metric.values[method.id]
      if (!Number.isFinite(value) || value < metric.min || value > metric.max) {
        context.addIssue({
          code: 'custom', path: ['metrics', index, 'values', method.id], message: 'Expected a value within the axis',
        })
      }
    }
  }
})

const affiliationMark = z.number().int().positive()

const project = z.strictObject({
  title: text, venue: text, affiliation: z.strictObject({ mark: affiliationMark, name: text }),
  authors: z.array(person.extend({ mark: affiliationMark })).min(1),
  links: z.array(link).min(1),
  teaser: image.extend({ caption: text }),
  tldr: z.strictObject({
    description: text,
    stats: z.array(z.strictObject({ value: z.number(), unit: text, label: text })).length(3),
  }),
  method: image.extend({ caption: text, number: z.number().positive().int() }),
  compare: z.strictObject({ baseline: image, ours: image }),
  results,
  videos: z.strictObject({
    baseline: video, ours: video, duration: z.number().positive(), description: text, captions: asset('vtt'),
    captionsKo: asset('vtt'),
  }),
  viewer: z.strictObject({ preview: image, src: asset('splat') }),
  bibtex,
}).superRefine(({ affiliation, authors }, context) => {
  for (const [index, author] of authors.entries()) {
    if (author.mark !== affiliation.mark) {
      context.addIssue({ code: 'custom', path: ['authors', index, 'mark'], message: 'Expected the affiliation mark' })
    }
  }
})

export const cvSectionIds = ['about', 'news', 'publications', 'software', 'education', 'experience', 'awards', 'service'] as const
const language = z.enum(['en', 'ko'])
const titleLang = language.optional()

const cv = z.strictObject({
  person, headline: text.optional(), role: text.optional(), affiliation: text, bio: text, links: z.array(cvLink).min(1),
  location: text.optional(), description: text.optional(), publicationsNote: text.optional(),
  about: z.strictObject({ label: text, tags: z.array(text).min(1).max(12) }).optional(),
  news: z.array(entry).min(1).optional(),
  publications: z.array(z.strictObject({
    id, title: text, titleLang, authors: z.array(person).min(1), venue: text, venueTag: text.optional(),
    thumbnail: image.optional(), links: z.array(link).min(1), bibtex: bibtex.optional(),
  })).min(1).refine(unique, 'Publication IDs must be unique'),
  software: z.array(z.strictObject({
    title: text, titleLang, description: text, tag: text.optional(), links: z.array(link).min(1),
  })).min(1).optional(),
  education: z.array(entry).min(1), experience: z.array(entry).min(1),
  awards: z.array(entry).min(1).optional(), service: z.array(entry).min(1).optional(),
  sections: z.array(z.enum(cvSectionIds)).refine(ids => new Set(ids).size === ids.length,
    'Section IDs must be unique').optional(),
}).superRefine((data, context) => {
  if (!data.sections) return
  for (const id of cvSectionIds) {
    const listed = data.sections.includes(id)
    if (listed !== (data[id] !== undefined)) {
      context.addIssue({
        code: 'custom', path: ['sections'],
        message: listed ? `Section ${id} is listed but missing from the CV` : `Section ${id} is present but not listed`,
      })
    }
  }
})

const paperFigure = z.strictObject({
  panels: z.array(image.extend({
    src: asset('webp', 'svg', 'png', 'jpg'),
    large: asset('webp', 'png', 'jpg').optional(),
    title: rich.optional(),
    caption: rich.optional(),
  })).min(1).max(4),
  caption: rich,
  credits: z.array(rich).min(1).max(4).optional(),
  zoom: z.number().int().min(320).max(4096).optional(),
}).refine(figure => figure.zoom === undefined || figure.panels.length === 1,
  { path: ['zoom'], message: 'Zoom requires a single panel' })

const blockFields = { id, nav: text.optional() }
const paperBlock = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('figure'), ...blockFields, label: text, figure: paperFigure }),
  z.strictObject({ kind: z.literal('band'), ...blockFields, label: text, text: rich }),
  z.strictObject({
    kind: z.literal('abstract'), ...blockFields, title: text, text, textLang: titleLang, open: z.boolean().optional(),
    translation: z.strictObject({ note: text, text, lang: language }).optional(),
  }),
  z.strictObject({
    kind: z.literal('section'), ...blockFields, title: text,
    items: z.array(z.discriminatedUnion('type', [
      z.strictObject({ type: z.literal('paragraph'), text: rich }),
      z.strictObject({ type: z.literal('note'), text: rich }),
      z.strictObject({ type: z.literal('bullets'), items: z.array(rich).min(1) }),
      z.strictObject({ type: z.literal('figure'), figure: paperFigure }),
      z.strictObject({
        type: z.literal('mount'), id: z.string().regex(/^[^\t\n\f\r \u0000]+$/),
        fallback: text, note: text.optional(), script: asset('js'),
        load: z.enum(['defer', 'visible']).optional(), pending: text.optional(),
      }).refine(item => item.pending === undefined || item.load === 'visible',
        { path: ['pending'], message: 'Pending text requires load "visible"' }),
    ])).min(1),
  }),
  z.strictObject({ kind: z.literal('bibtex'), ...blockFields, title: text }),
])

export function paperIdConflict({ sections, takeaway }: { sections: PaperBlock[], takeaway?: { id: string } }, mainId?: string) {
  const generated = new Map([
    ['top', 'generated masthead ID'],
    ['main', 'generated main ID'],
    ['content', 'generated default main ID'],
  ])
  if (sections.some(block => block.nav !== undefined)) {
    generated.set('section-nav', 'generated header navigation ID')
  }
  for (const block of sections) {
    if (block.kind === 'abstract' || block.kind === 'section' || block.kind === 'bibtex') {
      generated.set(block.id + '-heading', `generated heading ID for ${block.kind} "${block.id}"`)
    }
  }
  if (takeaway) generated.set(takeaway.id + '-label', 'generated takeaway label ID')
  if (mainId !== undefined && mainId !== 'main' && mainId !== 'content') {
    const owner = generated.get(mainId)
    if (owner) return `mainId "${mainId}" conflicts with the ${owner}`
    generated.set(mainId, 'generated main ID from mainId')
  }

  const authored = sections.flatMap((block, blockIndex) => {
    const path = `sections.${blockIndex}`
    const ids = [{ id: block.id, path: path + '.id' }]
    if (block.kind === 'section') {
      block.items.forEach((item, index) => {
        if (item.type === 'mount') ids.push({ id: item.id, path: `${path}.items.${index}.id` })
      })
    }
    return ids
  })
  if (takeaway) authored.push({ id: takeaway.id, path: 'takeaway.id' })
  const seen = new Map<string, string>()
  for (const { id, path } of authored) {
    const owner = generated.get(id)
    if (owner) {
      const reason = id === 'top' ? 'The top ID is reserved for the masthead. ' : ''
      return `${reason}ID "${id}" at ${path} conflicts with the ${owner}`
    }
    const previous = seen.get(id)
    if (previous) return `Block IDs must be unique across the paper. ID "${id}" at ${previous} also occurs at ${path}`
    seen.set(id, path)
  }
}

const paper = z.strictObject({
  title: text, brand: text.optional(), heroLabel: text.optional(), description: text, venue: text, venueHref: href.optional(),
  takeaway: z.strictObject({ id, label: text, text: rich }).optional(),
  authors: z.array(person.extend({ mark: affiliationMark.optional() })).min(1),
  affiliation: z.strictObject({ name: text, mark: affiliationMark.optional() }),
  links: z.array(link).min(1), notice: rich.optional(), footer: z.array(rich).min(1).max(6).optional(), bibtex,
  sections: z.array(paperBlock).min(1),
}).superRefine(({ affiliation, authors, sections, takeaway }, context) => {
  const conflict = paperIdConflict({ sections, takeaway })
  if (conflict) context.addIssue({ code: 'custom', path: ['sections'], message: conflict })
  for (const [index, author] of authors.entries()) {
    if (author.mark !== affiliation.mark) {
      context.addIssue({ code: 'custom', path: ['authors', index, 'mark'], message: 'Expected the affiliation mark' })
    }
  }
})

const localized = new Set([
  'site', 'home', 'navigation', 'skip', 'theme', 'fontNotice', 'fontLicences', 'project',
  'cv', 'projectSummary', 'cvSummary', 'method', 'results', 'videos', 'viewer', 'bibtex',
  'news', 'publications', 'education', 'experience', 'awards', 'service', 'label', 'ours',
  'baseline', 'play', 'pause', 'scrub', 'failed', 'reduced', 'metrics', 'methods', 'higher',
  'lower', 'table', 'showTable', 'copied', 'description', 'load', 'loading', 'loaded', 'fallback', 'retry',
  'reset', 'canvas', 'instructions', 'title', 'venue', 'affiliation', 'name', 'caption',
  'unit', 'alt', 'detail', 'headline', 'role', 'bio', 'location', 'publicationsNote', 'tag', 'copyright',
  'about', 'software', 'zoom', 'fit', 'region',
])

const paperLocalized = new Set([
  'title', 'brand', 'heroLabel', 'description', 'venue', 'label', 'nav', 'text', 'note', 'fallback', 'caption', 'alt', 'notice', 'name',
  'pending',
])

function checkParity(en: unknown, ko: unknown, path: (string | number)[] = [], isPaper = false, richText = false) {
  const mismatch = () => { throw new Error(`language parity at ${path.join('.') || '$'}`) }
  if (Array.isArray(en)) {
    if (!Array.isArray(ko) || en.length !== ko.length) return mismatch()
    en.forEach((value, index) => checkParity(value, ko[index], [...path, index], isPaper))
  } else if (en !== null && typeof en === 'object') {
    if (ko === null || typeof ko !== 'object' || Array.isArray(ko)) return mismatch()
    const expected = en as Record<string, unknown>
    const translated = ko as Record<string, unknown>
    const optionalTranslation = (key: string) => isPaper && key === 'translation' &&
      (!Object.hasOwn(expected, key) || !Object.hasOwn(translated, key))
    const keys = Object.keys(expected).filter(key => !optionalTranslation(key))
    if (keys.length !== Object.keys(translated).filter(key => !optionalTranslation(key)).length ||
        keys.some(key => !Object.hasOwn(translated, key))) return mismatch()
    keys.forEach(key => checkParity(expected[key], translated[key], [...path, key], isPaper,
      key === 'text' && ((path.length === 1 && path[0] === 'takeaway') ||
        expected.kind === 'band' || expected.type === 'paragraph' || expected.type === 'note')))
  } else {
    const key = path.at(-1)
    if (typeof en === 'string' && typeof ko === 'string') {
      if (isPaper) {
        const richLeaf = richText || key === 'caption' || key === 'notice' ||
          (key === 'title' && path.at(-3) === 'panels') ||
          (typeof key === 'number' && ['credits', 'footer', 'items'].some(field => field === path.at(-2)))
        if (richLeaf) {
          const expected = richHrefs(en).sort()
          const translated = richHrefs(ko).sort()
          if (expected.length !== translated.length || expected.some((href, i) => href !== translated[i])) mismatch()
          return
        }
        if (typeof key === 'string' && paperLocalized.has(key)) return
      } else {
        if (key === 'date' && en.replace(/(?:now|현재)$/, 'now') === ko.replace(/(?:now|현재)$/, 'now')) return
        if (typeof key === 'string' && localized.has(key) && (key !== 'bibtex' || path[0] === 'sections')) return
        if (typeof key === 'number' && (path.at(-2) === 'details' || (path[0] === 'about' && path[1] === 'tags'))) return
      }
    }
    if (en !== ko) mismatch()
  }
}

const schemas = { ui, project, cv, paper }
type ContentName = keyof typeof schemas

export function parsePair<K extends ContentName>(kind: K, en: unknown, ko: unknown, name: string = kind) {
  const schema = schemas[kind]
  function parse(value: unknown, lang: Lang): z.output<(typeof schemas)[K]> {
    const result = schema.safeParse(value)
    if (!result.success) {
      const issue = result.error.issues[0]
      throw new Error(`content/${name}.${lang}.json:${issue.path.join('.') || '$'}: ${issue.message}`)
    }
    return result.data as z.output<(typeof schemas)[K]>
  }
  const english = parse(en, 'en')
  const korean = parse(ko, 'ko')
  try {
    checkParity(english, korean, [], kind === 'paper')
  } catch (error) {
    throw new Error(`content/${name}.ko.json: ${(error as Error).message}`, { cause: error })
  }
  return { en: english, ko: korean }
}

let cachedProject: ReturnType<typeof parsePair<'project'>> | undefined
let cachedCv: ReturnType<typeof parsePair<'cv'>> | undefined
let cachedPaper: ReturnType<typeof parsePair<'paper'>> | undefined

export const content = {
  ui: parsePair('ui', uiEn, uiKo),
  get project() { return cachedProject ??= parsePair('project', projectEn, projectKo) },
  get cv() { return cachedCv ??= parsePair('cv', cvEn, cvKo) },
}

export function loadPaper() {
  return cachedPaper ??= parsePair('paper', projectEn, projectKo, 'project')
}

export type UI = z.infer<typeof ui>
export type Project = z.infer<typeof project>
export type CV = z.infer<typeof cv>
export type Picture = z.infer<typeof image>
export type Paper = z.infer<typeof paper>
export type PaperBlock = z.infer<typeof paperBlock>
export type PaperFigure = z.infer<typeof paperFigure>
