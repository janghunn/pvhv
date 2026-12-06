export function readRenderedText(root, excludeFigures = false) {
  const range = document.createRange()
  const clippingOverflow = new Set(['hidden', 'clip', 'auto', 'scroll'])

  function transparent(color) {
    const alpha = /\/\s*([^\s)]+)\s*\)$/.exec(color)?.[1] ??
      /^(?:rgba|hsla)\([^)]*,\s*([^\s,)]+)\s*\)$/.exec(color)?.[1]
    return color === 'transparent' || parseFloat(alpha) === 0
  }

  function textIsVisible(text, element, style) {
    if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true }) ||
        transparent(style.color) || transparent(style.webkitTextFillColor)) return false

    let left = -Infinity
    let top = -Infinity
    let right = Infinity
    let bottom = Infinity
    for (let ancestor = element; ancestor; ancestor = ancestor.parentElement) {
      const clipping = ancestor === element ? style : getComputedStyle(ancestor)
      // shortcut: CSS clip shapes on audited text are rejected conservatively, evaluate their geometry if a rendered segment needs partial clipping.
      if (clipping.clip !== 'auto' || clipping.clipPath !== 'none') return false
      // Only ancestors contribute clips. A BibTeX scrollport can clip its own
      // lines, while a figure's zoom frame leaves its sibling caption alone.
      const clipX = clippingOverflow.has(clipping.overflowX)
      const clipY = clippingOverflow.has(clipping.overflowY)
      if (!clipX && !clipY) continue
      const box = ancestor.getBoundingClientRect()
      if (clipX) {
        const edge = box.left + ancestor.clientLeft
        left = Math.max(left, edge)
        right = Math.min(right, edge + ancestor.clientWidth)
      }
      if (clipY) {
        const edge = box.top + ancestor.clientTop
        top = Math.max(top, edge)
        bottom = Math.min(bottom, edge + ancestor.clientHeight)
      }
    }
    range.selectNodeContents(text)
    const lines = [...range.getClientRects()].filter(rect => rect.width > 0 && rect.height > 0)
    const tolerance = 1
    return lines.length > 0 && left < right && top < bottom && lines.every(rect =>
      rect.left >= left - tolerance && rect.right <= right + tolerance &&
      rect.top >= top - tolerance && rect.bottom <= bottom + tolerance)
  }

  function read(element) {
    if (element.matches('script, style, template, noscript') ||
        (excludeFigures && element.tagName === 'FIGURE')) return '\n'
    const style = getComputedStyle(element)
    let text = ''
    for (const child of element.childNodes) {
      if (child.nodeType === 1) text += read(child)
      if (child.nodeType === 3) {
        // Keep hidden text from joining the visible fragments on either side.
        text += !child.data.trim() || textIsVisible(child, element, style) ? child.data : '\0'
      }
    }
    return /^inline(?:$|[- ])/.test(style.display) ? text : '\n' + text + '\n'
  }

  return read(root)
}
