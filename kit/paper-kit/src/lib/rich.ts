import { z } from 'astro/zod'
import { validHref, withBase } from './url.ts'

type Token = { kind: 'text' | 'open' | 'close' | 'link', value: string }

const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"' }

function parseRich(value: string): Token[] | undefined {
  if (value.length < 1 || value.length > 4000) return
  const pattern = /([^<&]+)|&(amp|lt|gt|quot);|<(i|b|sub|sup)>|<\/(i|b|sub|sup|a)>|<a href="([^"]+)">/gy
  const tokens: Token[] = []
  const stack: string[] = []
  while (pattern.lastIndex < value.length) {
    const match = pattern.exec(value)
    if (!match) return
    const [, text, entity, open, close, href] = match
    if (text || entity) {
      tokens.push({ kind: 'text', value: text ?? entities[entity] })
    } else if (open) {
      stack.push(open)
      tokens.push({ kind: 'open', value: open })
    } else if (close) {
      if (stack.pop() !== close) return
      tokens.push({ kind: 'close', value: close })
    } else {
      if (stack.includes('a') || !validHref(href)) return
      stack.push('a')
      tokens.push({ kind: 'link', value: href })
    }
  }
  if (!stack.length) return tokens
}

export const rich = z.string().refine(value => parseRich(value) !== undefined, 'Expected 1–4000 characters of valid rich text')

function richTokens(value: string) {
  const tokens = parseRich(value)
  if (!tokens) throw new Error('Invalid rich text')
  return tokens
}

function escapeHtml(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
}

export function renderRich(value: string) {
  return richTokens(value).map(token => {
    switch (token.kind) {
      case 'text': return escapeHtml(token.value)
      case 'open': return `<${token.value}>`
      case 'close': return `</${token.value}>`
      case 'link': return `<a href="${escapeHtml(withBase(token.value))}">`
    }
  }).join('')
}

export function richHrefs(value: string) {
  return richTokens(value).filter(token => token.kind === 'link').map(token => token.value)
}
