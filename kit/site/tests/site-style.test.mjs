import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import postcss from 'postcss'
import * as browser from '../tools/browser_check.mjs'
import { root } from '../vendor.mjs'

const pages = await Promise.all(['docs/index.html', 'docs/ko/index.html'].map(async file => {
  const html = await readFile(join(root, file), 'utf8')
  const styles = [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/g)].map(([, css]) => css)
  return { css: postcss.parse(styles.join('\n'), { from: file }), html }
}))

function ruleFor(css, selector) {
  const matches = []
  css.walkRules(rule => {
    if (rule.selectors.includes(selector)) matches.push(rule)
  })
  assert.equal(matches.length, 1, selector)
  return matches[0]
}

function value(rule, property) {
  return rule.nodes.find(node => node.type === 'decl' && node.prop === property)?.value
}

test('all pine tokens override the kit in both generated routes', () => {
  const colors = {
    '--color-accent': ['#356d1c', '#83bc66'],
    '--color-accent-text': ['#356d1c', '#83bc66'],
    '--color-border-selected': ['#356d1c', '#83bc66'],
    '--color-focus': ['#356d1c', '#83bc66'],
    '--color-accent-hover': ['#285215', '#b9e69f'],
    '--color-on-accent': ['#ffffff', '#171c11'],
    '--color-accent-subtle': ['#e3ebdf', '#293020'],
  }
  for (const { css } of pages) {
    for (const [token, [light, dark]] of Object.entries(colors)) {
      const unlayered = []
      css.walkDecls(token, decl => {
        if (decl.parent.parent.type === 'root') {
          assert.ok(!decl.important, token)
          unlayered.push([decl.parent.selector.replaceAll('"', ''), decl.value])
        }
      })
      assert.deepEqual(unlayered.filter(([selector]) => !selector.includes('[data-theme=dark]')),
        [[':root', light]], token)
      assert.deepEqual(unlayered.filter(([selector]) => selector.includes('[data-theme=dark]') &&
        selector !== '[data-theme=dark]'), [[':root[data-theme=dark]', dark]], token)
    }
  }
})

test('browser accent audit checks all three computed tokens in both themes', async () => {
  const tokens = ['--color-accent', '--color-focus', '--color-border-selected']
  const document = { documentElement: {} }
  const pageWithColors = colors => ({
    evaluate: fn => vm.runInNewContext(`(${fn.toString()})()`, {
      document,
      getComputedStyle(node) {
        assert.equal(node, document.documentElement)
        return { getPropertyValue: token => colors[token] }
      },
    }),
  })
  for (const [theme, expected] of [['light', '#356d1c'], ['dark', '#83bc66']]) {
    const colors = Object.fromEntries(tokens.map(token => [token, '  ' + expected + '\n']))
    await browser.checkPineAccent(pageWithColors(colors), theme)
    for (const token of tokens) {
      const mismatched = { ...colors, [token]: 'oklch(.806 .087 255)' }
      await assert.rejects(browser.checkPineAccent(pageWithColors(mismatched), theme), /Pine accent tokens/)
    }
  }
})

test('the venue link underlines on hover and keyboard focus', () => {
  for (const { css } of pages) {
    assert.equal(value(ruleFor(css, '#top .pk-venue'), 'text-decoration'), 'none')
    for (const state of ['hover', 'focus-visible']) {
      assert.equal(value(ruleFor(css, '#top .pk-venue:' + state), 'text-decoration'), 'underline')
    }
  }
})

test('the shared hero margin applies when the overview immediately follows', () => {
  for (const { css, html } of pages) {
    const start = html.indexOf('<section id="top"')
    assert.ok(start >= 0)
    let depth = 0
    const heroEnd = [...html.slice(start).matchAll(/<\/?section\b[^>]*>/g)].find(([tag]) => {
      depth += tag.startsWith('</') ? -1 : 1
      return depth === 0
    })
    assert.ok(heroEnd)
    assert.match(html.slice(start + heroEnd.index + heroEnd[0].length), /^\s*<section id="overview"/)
    const rule = ruleFor(css, '#top:has(+ #overview)')
    assert.equal(rule.parent.type, 'root')
    assert.equal(value(rule, 'margin-block-end'), '2.5rem')
    const gapSelectors = []
    css.walkDecls('margin-block-end', decl => {
      const selectors = decl.parent.selectors ?? []
      gapSelectors.push(...selectors.filter(selector => selector.startsWith('#top') && selector.includes('#overview')))
    })
    assert.deepEqual(gapSelectors, ['#top:has(+ #overview)'])
  }
})

test('the dark method image filter applies only on screen', () => {
  for (const { css } of pages) {
    const rule = ruleFor(css, ':root[data-theme="dark"] #method .pk-figure-frame img')
    assert.equal(rule.parent.name, 'media')
    assert.equal(rule.parent.params, 'screen')
    assert.match(value(rule, 'filter'), /invert\([^)]+\) hue-rotate\(180deg\)/)
  }
})

test('teaser and Results images share a loading background', () => {
  for (const { css } of pages) {
    const selectors = []
    css.walkDecls('background', decl => {
      if (decl.value === 'var(--color-surface-sunken)') {
        selectors.push(...(decl.parent.selectors ?? []).filter(selector => selector.includes('.pk-figure-frame img')))
      }
    })
    assert.deepEqual(selectors, ['#overview .pk-figure-frame img', '#results .pk-figure-frame img'])
  }
})

test('the demo frame uses the card radius and preserves the direct mount fallback', () => {
  for (const { css, html } of pages) {
    const frame = ruleFor(css, '#demo-root')
    assert.equal(value(frame, 'border'), '1px solid var(--color-border)')
    assert.equal(value(frame, 'border-radius'), value(ruleFor(css, '.pk-card'), 'border-radius'))
    assert.equal(value(frame, 'background'), 'var(--color-surface)')
    assert.equal(value(frame, 'padding'), 'var(--spacing-4)')
    assert.match(html, /<div id="demo-root"[^>]*>\s*<div class="slot-box pk-mount-fallback"/)
    const host = css.nodes.find(node => node.type === 'rule' && node.selector === ':root')
    assert.equal(value(host, '--ink'), 'var(--color-text)')
    assert.equal(value(host, '--focus'), 'var(--color-focus)')
  }
})

test('both generated routes show a pending notice and request the demo only near the viewport', () => {
  const notices = [
    'The interactive demo loads when you scroll here.',
    '이 위치까지 스크롤하면 인터랙티브 데모를 불러옵니다.',
  ]
  for (const [index, { html }] of pages.entries()) {
    const mountTag = html.match(/<div id="demo-root"[^>]*>/)?.[0]
    assert.ok(mountTag)
    const dataset = Object.fromEntries([...mountTag.matchAll(/ data-(src|pending)="([^"]*)"/g)]
      .map(([, key, value]) => [key, value]))
    assert.deepEqual(dataset, { src: '/pvhv/assets/js/demo.js', pending: notices[index] })
    const source = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)]
      .map(([, script]) => script).find(script => script.includes('getElementById("demo-root")'))
    assert.ok(source, 'Missing the demo viewport loader')
    assert.doesNotMatch(html, /<script\b[^>]*src="\/pvhv\/assets\/js\/demo\.js"/)

    const notice = { textContent: 'Static fallback' }
    const mount = { dataset, querySelector: () => notice }
    const scripts = []
    const document = {
      getElementById(id) {
        assert.equal(id, 'demo-root')
        return mount
      },
      createElement(tag) {
        assert.equal(tag, 'script')
        return {}
      },
      body: { append: script => scripts.push(script.src) },
    }
    let onIntersection
    let disconnected = false
    class IntersectionObserver {
      constructor(callback, options) {
        assert.equal(options.rootMargin, '100% 0px')
        onIntersection = callback
      }
      observe(element) { assert.equal(element, mount) }
      disconnect() { disconnected = true }
    }
    vm.runInNewContext(source, { document, IntersectionObserver })
    assert.equal(notice.textContent, notices[index])
    assert.deepEqual(scripts, [])
    onIntersection([{ isIntersecting: false }])
    assert.deepEqual(scripts, [])
    onIntersection([{ isIntersecting: true }])
    onIntersection([{ isIntersecting: true }])
    assert.equal(disconnected, true)
    assert.deepEqual(scripts, ['/pvhv/assets/js/demo.js'])

    scripts.length = 0
    notice.textContent = 'Static fallback'
    vm.runInNewContext(source, { document })
    assert.equal(notice.textContent, notices[index])
    assert.deepEqual(scripts, ['/pvhv/assets/js/demo.js'])
  }
})

test('the method figures have a larger row gap below the desktop breakpoint', () => {
  for (const { css } of pages) {
    const frame = ruleFor(css, '#method .pk-figure-frame')
    assert.equal(frame.parent.name, 'media')
    assert.equal(frame.parent.params, '(width < 64rem)')
    assert.equal(value(frame, 'row-gap'), '1.5rem')
  }
})

test('theme controls name the pressed state in both languages', () => {
  assert.match(pages[0].html, /<button[^>]*data-pk="theme-toggle"[^>]*aria-pressed="false">Dark theme<\/button>/)
  assert.match(pages[1].html, /<button[^>]*data-pk="theme-toggle"[^>]*aria-pressed="false">다크 테마<\/button>/)
})
