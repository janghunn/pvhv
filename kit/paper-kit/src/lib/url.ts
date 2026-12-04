export function withBase(path: string) {
  if (!path.startsWith('/') || path.startsWith('//')) return path
  const base = import.meta.env?.BASE_URL ?? '/'
  return base + path.slice(1)
}

export function validHref(value: string) {
  if (/[\s\\\u0000-\u001f\u007f]/u.test(value)) return false
  if (value.startsWith('#')) return value.length > 1
  if (value.startsWith('/')) {
    if (value.startsWith('//')) return false
    const path = value.split(/[?#]/, 1)[0]
    return !/(?:^|\/)\.{1,2}(?:\/|$)|%2[ef]/i.test(path) &&
      path === new URL(value, 'https://x/').pathname
  }

  const authority = /^https:\/\/([^/?#]+)/i.exec(value)?.[1]
  if (!authority || authority.includes('@')) return false
  const url = URL.parse(value)
  return url?.protocol === 'https:' && !url.username && !url.password
}
