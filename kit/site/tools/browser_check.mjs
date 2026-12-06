import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, mkdir, lstat, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { root } from '../vendor.mjs'
import { committedFiles, mount, siteCommit, startStaticServer, stopServer } from './serve.mjs'

const exec = promisify(execFile)
// Walk ancestors so destinations in a different clone or through a symlink are refused.
async function requireAllowed(directory, flag) {
  for (let parent = directory; parent !== path.dirname(parent); parent = path.dirname(parent)) {
    const relative = path.relative(parent, directory)
    if (!/^(?:docs|kit\/paper-kit)(?:\/|$)/.test(relative)) continue
    const marker = await lstat(path.join(parent, '.git')).catch(error => {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error
    })
    if (marker) throw new Error(`Refusing ${flag} output in a protected path: ${directory}`)
  }
}

export async function temporaryDirectory(prefix) {
  return mkdtemp(path.join(await realpath(tmpdir()), prefix))
}

export async function reserveOutputDirectory(directory) {
  await mkdir(path.dirname(directory), { recursive: true })
  await mkdir(directory)
}

export async function withEvidenceDirectory(directory, run) {
  if (directory) await reserveOutputDirectory(directory)
  try {
    return await run()
  } catch (error) {
    if (directory) await rm(directory, { recursive: true, force: true })
    throw error
  }
}

async function canonicalOutput(directory) {
  try {
    return await realpath(directory)
  } catch (error) {
    const parent = path.dirname(directory)
    if (error.code !== 'ENOENT' || parent === directory) throw error
    return path.join(await canonicalOutput(parent), path.basename(directory))
  }
}

export async function outputArgument(args, flag, tool) {
  if (!args.length) return null
  if (args.length !== 2 || args[0] !== flag || !args[1] || args[1].startsWith('--')) {
    throw new Error(`Usage: node kit/site/tools/${tool}.mjs [${flag} <new dir>]`)
  }
  const directory = path.resolve(args[1])
  await requireAllowed(directory, flag)
  const canonical = await canonicalOutput(directory)
  await requireAllowed(canonical, flag)
  return canonical
}

export async function chromePath() {
  const commands = process.env.CHROME ? [process.env.CHROME] :
    ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']
  for (const command of commands) {
    const candidates = command.includes('/') ? [path.resolve(command)] :
      (process.env.PATH ?? '').split(path.delimiter).map(dir => path.resolve(dir, command))
    for (const file of candidates) {
      try {
        await access(file, constants.X_OK)
        if ((await stat(file)).isFile()) return file
      } catch (error) {
        if (!['EACCES', 'ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) throw error
      }
    }
  }
  throw new Error('Chrome or Chromium executable not found. Set CHROME to its path.')
}

async function waitFor(check, description, signal, timeout = 20000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    signal.throwIfAborted();
    const result = await check();
    if (result) return result;
    if (Date.now() >= deadline) throw new Error('timed out waiting for ' + description);
    await sleep(50, undefined, {signal});
  }
}

class CDP {
  constructor(socket, signal) {
    this.socket = socket;
    this.signal = signal;
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Set();
    socket.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      if (message.method) {
        for (const listener of this.listeners) listener(message);
      } else {
        this.pending.get(message.id)?.(message.error && new Error(message.error.message), message.result);
      }
    });
    const cancel = error => {
      for (const finish of this.pending.values()) finish(error);
    };
    socket.addEventListener('close', () => cancel(new Error('Chrome DevTools disconnected')));
    signal.addEventListener('abort', () => cancel(signal.reason), {once: true});
  }

  send(method, params = {}, sessionId) {
    this.signal.throwIfAborted();
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const finish = (error, result) => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (error) reject(error);
        else resolve(result);
      };
      const timer = setTimeout(() => finish(new Error('DevTools timed out: ' + method)), 20000);
      this.pending.set(id, finish);
      try {
        this.socket.send(JSON.stringify({id, method, params, sessionId}));
      } catch (error) {
        finish(error);
      }
    });
  }
}

export function visibleText() {
  const records = [];
  for (const element of document.querySelectorAll('body, body *')) {
    if (element.closest('details:not([open]) > :not(summary), .sr-only:not(:focus)')) continue;
    const styles = getComputedStyle(element);
    if (styles.visibility !== 'visible' || element.closest('script, style, template, noscript')) continue;
    const text = [...element.childNodes].filter(node => {
      if (node.nodeType !== Node.TEXT_NODE || !node.textContent.trim()) return false;
      const range = document.createRange();
      range.selectNodeContents(node);
      return [...range.getClientRects()].some(rect => rect.width > 0 && rect.height > 0);
    });
    if (!text.length) continue;
    const layers = [];
    for (let ancestor = element; ancestor; ancestor = ancestor.parentElement) {
      const style = getComputedStyle(ancestor);
      layers.push({color: style.backgroundColor, image: style.backgroundImage, opacity: Number(style.opacity)});
    }
    if (layers.some(layer => layer.opacity === 0)) continue;
    const svg = element.namespaceURI === 'http://www.w3.org/2000/svg';
    const fillOpacity = svg ? Number(styles.fillOpacity) : 1;
    records.push({
      element: element.id ? '#' + element.id : element.tagName.toLowerCase(),
      text: text.map(node => node.textContent.trim()).join(' ').slice(0, 100),
      foreground: svg ? styles.fill : (styles.webkitTextFillColor || styles.color),
      svg,
      fillOpacity,
      font_size: parseFloat(styles.fontSize),
      weight: parseFloat(styles.fontWeight),
      layers,
    });
  }
  return records;
}

function parseColor(css) {
  const match = /^([\w-]+)\(([^)]+)\)$/.exec(css);
  if (!match) throw new Error('unsupported color ' + css);
  const [, kind, body] = match;
  const parts = body.trim().split(/[\s,/]+/);
  if (kind === 'color' && parts.shift() !== 'srgb') throw new Error('unsupported color ' + css);
  if (parts.length < 3 || parts.length > 4) throw new Error('malformed color ' + css);
  const rgb = kind === 'rgb' || kind === 'rgba';
  const number = (value, scale = 1) => {
    if (value === 'none') return 0;
    const result = value.endsWith('%') ? Number(value.slice(0, -1)) / 100 : Number(value) / scale;
    if (!Number.isFinite(result)) throw new Error('malformed color ' + css);
    return result;
  };
  const channels = parts.slice(0, 3).map(value => number(value, rgb ? 255 : 1));
  const alpha = parts.length === 4 ? number(parts[3]) : 1;
  if (rgb || kind === 'color') return [...channels, alpha];
  if (kind !== 'oklch' && kind !== 'oklab') throw new Error('unsupported color ' + css);
  let [L, a, b] = channels;
  if (kind === 'oklch') {
    const angle = b * Math.PI / 180;
    [a, b] = [a * Math.cos(angle), a * Math.sin(angle)];
  }
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.2914855480 * b) ** 3;
  const linear = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
  ];
  const transfer = v => v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055;
  return [...linear.map(value => transfer(Math.min(1, Math.max(0, value)))), alpha];
}

function over(top, bottom) {
  const uncovered = bottom[3] * (1 - top[3]);
  const alpha = top[3] + uncovered;
  if (!alpha) return [0, 0, 0, 0];
  return [...top.slice(0, 3).map((value, i) => (value * top[3] + bottom[i] * uncovered) / alpha), alpha];
}

function luminance(channels) {
  const [r, g, b] = channels.map(value => value <= 0.04045 ?
    value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastFor(record) {
  const {element, text, foreground, svg, fillOpacity, layers, font_size, weight} = record;
  const minimum = font_size >= 24 || (font_size >= 18.66 && weight >= 700) ? 3 : 4.5;
  let face;
  try {
    face = parseColor(foreground);
  } catch (error) {
    if (svg) throw new Error('unhandled svg paint');
    throw error;
  }
  face[3] *= fillOpacity;
  let backdrop = [0, 0, 0, 0];
  for (const [index, layer] of layers.entries()) {
    if (layer.image !== 'none' && backdrop[3] < 1) throw new Error('unhandled background');
    const paint = parseColor(layer.color);
    face = over(face, paint);
    backdrop = over(backdrop, paint);
    face[3] *= layer.opacity;
    backdrop[3] *= layer.opacity;
    if (backdrop[3] === 1 && layers.slice(index + 1).every(ancestor => ancestor.opacity === 1)) break;
  }
  if (backdrop[3] !== 1) throw new Error('no opaque background');
  const a = luminance(face);
  const b = luminance(backdrop);
  const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  return {element, text, ratio, minimum, pass: ratio >= minimum};
}

function auditContrast(text) {
  const records = text.map(record => {
    try {
      return contrastFor(record);
    } catch (error) {
      return {element: record.element, text: record.text, error: error.message, pass: false};
    }
  });
  const weakest = records.reduce((best, record) => record.ratio < (best?.ratio ?? Infinity) ? record : best, null);
  const failures = records.filter(record => !record.pass);
  return {records, minimum_ratio: weakest?.ratio ?? null, weakest, failures,
    elements_read: records.length, pass: records.length > 0 && failures.length === 0};
}
async function paperFonts({evaluate, send}) {
  const loaded = await evaluate(() => [...document.fonts].filter(face => face.status === 'loaded')
    .map(face => face.family.replace(/^["']|["']$/g, '')));
  const {root: documentNode} = await send('DOM.getDocument', {depth: -1});
  const parents = [];
  function visit(node) {
    if (['SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT', 'HEAD'].includes(node.nodeName)) return;
    const children = node.children ?? [];
    if (node.nodeType === 1 && children.some(child => child.nodeType === 3 && child.nodeValue.trim())) {
      parents.push(node.nodeId);
    }
    for (const child of children) visit(child);
  }
  visit(documentNode);
  const glyphs = {};
  for (let i = 0; i < parents.length; i += 24) {
    const readings = await Promise.all(parents.slice(i, i + 24).map(nodeId => send('CSS.getPlatformFontsForNode', {nodeId})));
    for (const {fonts} of readings) {
      for (const {familyName, glyphCount, isCustomFont} of fonts) {
        if (isCustomFont && glyphCount) glyphs[familyName] = (glyphs[familyName] ?? 0) + glyphCount;
      }
    }
  }
  const count = pattern => Object.entries(glyphs).reduce((sum, [family, glyphs]) =>
    sum + (pattern.test(family) ? glyphs : 0), 0);
  const totals = {geist: count(/^geist(?: variable)?$/i), s_core_dream: count(/s[ -]?core|dream|에스코어/i)};
  return {loaded, glyphs, totals, text_nodes_read: parents.length,
    pass: loaded.includes('Geist Variable') && loaded.includes('S-Core Dream') &&
      totals.geist > 0 && totals.s_core_dream > 0};
}


export function loopback(url) {
  try {
    const parsed = new URL(url)
    if (parsed.protocol === 'blob:') return loopback(parsed.pathname)
    return parsed.protocol === 'data:' ||
      (['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol) && parsed.hostname === '127.0.0.1')
  } catch {
    return false
  }
}

export async function withChrome(chrome, signal, execute, graphics) {
  const profile = await temporaryDirectory('pvhv-chrome-')
  let child, closed, socket
  try {
    child = spawn(chrome, [
      '--headless=new', ...graphics, '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
      '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check', '--hide-scrollbars',
      // CPU rasterization prevents a headless Chrome crash during full-page capture of the decoded result images.
      '--disable-gpu-rasterization',
      '--disable-extensions', '--disable-background-networking', '--disable-component-update',
      '--disable-sync', '--disable-features=Translate,OptimizationHints,MediaRouter', 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'] })
    closed = new Promise(resolve => child.once('close', () => resolve(true)))
    let stderr = ''
    let spawnError
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-65536) })
    child.once('error', error => { spawnError = error })
    const address = await waitFor(() => {
      if (spawnError) throw spawnError
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error('Chrome exited before DevTools started: ' + stderr.trim())
      }
      return stderr.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/\S+)/)?.[1]
    }, 'Chrome DevTools', signal)
    socket = new WebSocket(address)
    const connection = AbortSignal.any([signal, AbortSignal.timeout(10000)])
    await new Promise((resolve, reject) => {
      connection.throwIfAborted()
      connection.addEventListener('abort', () => reject(connection.reason), { once: true })
      socket.addEventListener('open', resolve, { once: true, signal: connection })
      socket.addEventListener('error', () => reject(new Error('Could not connect to Chrome DevTools')),
        { once: true, signal: connection })
    })
    const cdp = new CDP(socket, signal)
    const { product } = await cdp.send('Browser.getVersion')
    return await execute(cdp, product)
  } finally {
    socket?.close()
    try {
      if (child) {
        child.kill('SIGTERM')
        if (!await Promise.race([closed, sleep(3000, false, { ref: false })])) {
          child.kill('SIGKILL')
          await closed
        }
      }
    } finally {
      await rm(profile, { recursive: true, force: true })
    }
  }
}

export async function withPages(cdp, audit) {
  const { browserContextId } = await cdp.send('Target.createBrowserContext')
  const listeners = []
  const problems = []
  async function open(width) {
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId })
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })
    const send = (method, params) => cdp.send(method, params, sessionId)
    const events = new Map()
    const listener = ({ method, params, sessionId: source }) => {
      if (source !== sessionId) return
      events.get(method)?.(params)
      if (method === 'Network.requestWillBeSent' || method === 'Network.webSocketCreated') {
        const url = params.request?.url ?? params.url
        if (!loopback(url)) problems.push('External request: ' + url)
      } else if (method === 'Network.responseReceived' && params.response.status >= 400) {
        problems.push(`HTTP ${params.response.status}: ${params.response.url}`)
      } else if (method === 'Network.loadingFailed' && !params.canceled) {
        problems.push('Request failed: ' + params.errorText)
      } else if (method === 'Runtime.consoleAPICalled' && ['error', 'assert'].includes(params.type)) {
        problems.push(params.args.map(arg => arg.value ?? arg.description).join(' '))
      } else if (method === 'Runtime.exceptionThrown') {
        problems.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text)
      } else if (method === 'Log.entryAdded' && params.entry.level === 'error') {
        problems.push(params.entry.text)
      }
    }
    cdp.listeners.add(listener)
    listeners.push(listener)
    await Promise.all(['Page', 'Runtime', 'Network', 'Log', 'DOM'].map(domain => send(domain + '.enable')))
    await send('CSS.enable')
    await send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false })

    const evaluate = async (fn, ...args) => {
      const expression = `(${fn.toString()})(${args.map(value => JSON.stringify(value)).join(',')})`
      const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
      if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
      }
      return result.result.value
    }
    async function waitAt(url) {
      await waitFor(async () => {
        if (problems.length) throw new Error(problems.join('\n'))
        try {
          return await evaluate(expected => location.href === expected && document.readyState === 'complete', url)
        } catch (error) {
          if (!/context (?:was destroyed|with specified id)|Inspected target navigated/i.test(error.message)) throw error
          return false
        }
      }, url, cdp.signal)
    }
    async function navigate(url, expected = url) {
      const { errorText } = await send('Page.navigate', { url })
      if (errorText && !(url !== expected && errorText === 'net::ERR_ABORTED')) {
        throw new Error('Navigation failed: ' + errorText)
      }
      await waitAt(expected)
    }
    return { send, evaluate, waitAt, navigate, signal: cdp.signal, events }
  }

  let auditFailed = false
  try {
    await audit(open)
    if (problems.length) throw new Error(problems.join('\n'))
  } catch (error) {
    auditFailed = true
    throw error
  } finally {
    for (const listener of listeners) cdp.listeners.delete(listener)
    if (!cdp.signal.aborted) {
      try {
        await cdp.send('Target.disposeBrowserContext', { browserContextId })
      } catch (error) {
        if (!auditFailed) throw error
      }
    }
  }
}

async function clickControl({ evaluate, send }, selector) {
  const { x, y } = await evaluate(selector => {
    const control = document.querySelector(selector)
    if (!control) throw new Error('Click target missing: ' + selector)
    control.scrollIntoView({ block: 'center' })
    const rect = control.getBoundingClientRect()
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
  }, selector)
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
}

export function verifyPng(png, width, height) {
  if (png.length < 45 || png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
      png.readUInt32BE(8) !== 13 || png.toString('ascii', 12, 16) !== 'IHDR' ||
      png.readUInt32BE(16) !== width || png.readUInt32BE(20) !== height ||
      png.subarray(-12).toString('hex') !== '0000000049454e44ae426082') {
    throw new Error('Screenshot did not capture the full page at the expected resolution')
  }
}

async function verifyResultImages(png, boxes) {
  requireState(boxes.length === 2, 'Results screenshot image count', boxes.length)
  const { default: sharp } = await import('sharp')
  const { data, info: { width, height, channels } } = await sharp(png).removeAlpha().raw()
    .toBuffer({ resolveWithObject: true })
  for (const [index, box] of boxes.entries()) {
    // Check the middle half of each axis to exclude rounded corners.
    const left = Math.ceil(box.left + box.width / 4)
    const right = Math.floor(box.left + box.width * 3 / 4)
    const top = Math.ceil(box.top + box.height / 4)
    const bottom = Math.floor(box.top + box.height * 3 / 4)
    requireState(left >= 0 && top >= 0 && left < right && top < bottom && right <= width && bottom <= height,
      `Results image ${index + 1} screenshot bounds`, box)

    const sample = data.readUIntBE((top * width + left) * channels, channels)
    let uniform = true
    for (let y = top; uniform && y < bottom; y++) {
      for (let x = left; x < right; x++) {
        if (data.readUIntBE((y * width + x) * channels, channels) !== sample) {
          uniform = false
          break
        }
      }
    }
    if (uniform) throw new Error(`Results image ${index + 1} is uniform in the screenshot`)
  }
}

export async function checkMethodPanels(page, theme) {
  const panels = await page.evaluate(async () => {
    const images = [...document.querySelectorAll('#method .pk-figure-frame img')]
    return Promise.all(images.map(async image => {
      await image.decode()
      const rect = image.getBoundingClientRect()
      const x = Math.ceil(rect.left + scrollX)
      const y = Math.ceil(rect.top + scrollY)
      return { x, y, width: Math.floor(rect.right + scrollX) - x, height: Math.floor(rect.bottom + scrollY) - y,
        visible: image.naturalWidth > 0 && image.checkVisibility({ opacityProperty: true, visibilityProperty: true }) }
    }))
  })
  requireState(panels.length === 3, 'Method panel image count', panels.length)
  const { default: sharp } = await import('sharp')
  for (const [index, { x, y, width, height, visible }] of panels.entries()) {
    const label = `Method panel ${index + 1}`
    requireState(visible && x >= 0 && y >= 0 && width >= 40 && height >= 40,
      label + ' image visibility', { x, y, width, height, visible })
    const { data } = await page.send('Page.captureScreenshot', {
      format: 'png', captureBeyondViewport: true, clip: { x, y, width, height, scale: 1 },
    })
    const png = Buffer.from(data, 'base64')
    verifyPng(png, width, height)
    const image = sharp(png).removeAlpha()
    // Sample inside the rounded corner and above the first marks in the SVGs.
    const canvas = await image.clone().extract({
      left: Math.ceil(width * 0.05), top: Math.ceil(height * 0.025),
      width: Math.max(1, Math.floor(width * 0.03)), height: Math.max(1, Math.floor(height * 0.02)),
    }).raw().toBuffer()
    requireState(canvas.every(channel => theme === 'dark' ? channel <= 80 : channel >= 240),
      label + ' canvas for ' + theme + ' theme', [Math.min(...canvas), Math.max(...canvas)])
    const detail = await image.extract({
      left: Math.floor(width / 4), top: Math.floor(height / 4),
      width: Math.floor(width / 2), height: Math.floor(height / 2),
    }).raw().toBuffer()
    const { channels } = await sharp(detail, { raw: {
      width: Math.floor(width / 2), height: Math.floor(height / 2), channels: 3,
    } }).stats()
    requireState(channels.some(channel => channel.stdev > 5),
      label + ' diagram detail', channels.map(channel => channel.stdev))
  }
}

async function stitchTiles(tiles, width, height) {
  const { default: sharp } = await import('sharp')
  return sharp({ create: { width, height, channels: 3, background: '#fff' } })
    .composite(tiles).png().toBuffer()
}

export async function capture(page, width, file) {
  const viewportHeight = await page.evaluate(() => {
    for (const element of document.querySelectorAll('*')) {
      const { position } = getComputedStyle(element)
      if ((position === 'fixed' || position === 'sticky') && !element.matches('.sr-only:not(:focus)') &&
          element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) {
        const selector = element.id ? '#' + CSS.escape(element.id) :
          element.localName + [...element.classList].map(name => '.' + CSS.escape(name)).join('')
        throw new Error(`Cannot capture tiles with a visible ${position} element ${selector}`)
      }
    }
    return innerHeight
  })
  const { cssContentSize } = await page.send('Page.getLayoutMetrics')
  const height = Math.ceil(cssContentSize.height)
  requireState(Number.isSafeInteger(height) && height > 0 && Number.isSafeInteger(viewportHeight) && viewportHeight > 0,
    'Screenshot dimensions', { height, viewportHeight })

  const tiles = []
  let tilesCaptured = false
  try {
    for (let top = 0; top < height; top += viewportHeight) {
      const scrollY = await page.evaluate(async top => {
        scrollTo({ left: 0, top, behavior: 'instant' })
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        const visible = [...document.images].filter(image => {
          const rect = image.getBoundingClientRect()
          return rect.width > 0 && rect.height > 0 && rect.left < innerWidth && rect.right > 0 &&
            rect.top < innerHeight && rect.bottom > 0
        })
        await Promise.all(visible.map(image => image.decode()))
        return window.scrollY
      }, top)
      const tileHeight = Math.min(viewportHeight, height - top)
      // The last scroll may clamp. Clip in document coordinates to keep only the remaining rows.
      requireState(Math.floor(scrollY) <= top && top + tileHeight <= Math.ceil(scrollY + viewportHeight),
        'Screenshot tile outside viewport', { top, tileHeight, scrollY, viewportHeight })
      const { data } = await page.send('Page.captureScreenshot', {
        format: 'png', clip: { x: 0, y: top, width, height: tileHeight, scale: 1 },
      })
      const input = Buffer.from(data, 'base64')
      verifyPng(input, width, tileHeight)
      tiles.push({ input, left: 0, top })
    }
    tilesCaptured = true
  } finally {
    try {
      await page.evaluate(() => scrollTo({ left: 0, top: 0, behavior: 'instant' }))
    } catch (error) {
      if (tilesCaptured) throw error
    }
  }
  const boxes = await page.evaluate(() =>
    [...document.querySelectorAll('#results img')].map(image => {
      const { left, top, width, height } = image.getBoundingClientRect()
      return { left, top, width, height }
    }))
  const png = await stitchTiles(tiles, width, height)
  verifyPng(png, width, height)
  await verifyResultImages(png, boxes)
  await writeFile(file, png, { flag: 'wx' })
  return height
}

function requireState(condition, label, observed) {
  if (!condition) throw new Error(label + ': ' + JSON.stringify(observed))
}

const routes = [['en', mount], ['ko', mount + 'ko/']]
const anchors = ['main', 'top', 'overview', 'takeaway', 'abstract', 'method', 'demo', 'results', 'reimplementation', 'bibtex']
const languageLink = '[data-pk="lang-link"]'
const fallbackMarker = 'EXT_color_buffer_float'

async function loadExpectedSegments(signal) {
  const directory = await temporaryDirectory('pvhv-segments-')
  try {
    const file = path.join(directory, 'segments.json')
    await exec('python3', ['-B', 'kit/site/checks/content_diff.py', '--export', file], { cwd: root, signal })
    return JSON.parse(await readFile(file, 'utf8'))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

export function installRenderedAudit(readText, audit) {
  let mountNoticeText = ''
  window.__pvhvAuditContent = records => audit(records, readText, mountNoticeText)
  // Capture the visible notice after inline startup and before the demo replaces its slot.
  document.addEventListener('readystatechange', () => {
    const node = document.querySelector('#demo-root > .slot-box')
    if (!node || document.readyState !== 'interactive') return
    mountNoticeText = readText(node)
  })
}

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
      // shortcut: Reject transforms beyond positive 2D scale and translation, evaluate their geometry if audited text needs them.
      if (clipping.rotate !== 'none') return false
      if (clipping.scale !== 'none') {
        const factors = clipping.scale.split(/\s+/)
          .map(value => value.endsWith('%') ? parseFloat(value) / 100 : Number(value))
        if (factors.some(factor => !(factor > 0)) || (factors[2] !== undefined && factors[2] !== 1)) return false
      }
      if (clipping.translate !== 'none') {
        // Computed x and y can contain spaces inside CSS math functions.
        let components = clipping.translate
        while (/\([^()]*\)/.test(components)) components = components.replace(/\([^()]*\)/g, '')
        const z = components.split(/\s+/)[2]
        if (z !== undefined && parseFloat(z) !== 0) return false
      }
      if (clipping.transform !== 'none') {
        if (!clipping.transform.startsWith('matrix(')) return false
        const [a, b, c, d] = clipping.transform.slice(7, -1).split(',').map(Number)
        if (!(a > 0 && d > 0 && b === 0 && c === 0)) return false
      }
      // Only ancestors contribute clips. A BibTeX scrollport can clip its own
      // lines, while a figure's zoom frame leaves its sibling caption alone.
      const clipX = clippingOverflow.has(clipping.overflowX)
      const clipY = clippingOverflow.has(clipping.overflowY)
      if (!clipX && !clipY) continue
      const box = ancestor.getBoundingClientRect()
      const { offsetWidth, offsetHeight } = ancestor
      if (!(offsetWidth > 0 && offsetHeight > 0)) return false
      // shortcut: Rounding can mask scale changes of up to 0.5px, use exact layout dimensions if finer precision is needed.
      const sx = Math.abs(box.width - offsetWidth) <= 0.5 ? 1 : box.width / offsetWidth
      const sy = Math.abs(box.height - offsetHeight) <= 0.5 ? 1 : box.height / offsetHeight
      // shortcut: Reject scaled rounded clips conservatively on two clipped axes, evaluate corner geometry if audited text needs it.
      if (clipX && clipY && (Math.abs(sx - 1) > 1e-6 || Math.abs(sy - 1) > 1e-6) &&
          [clipping.borderTopLeftRadius, clipping.borderTopRightRadius,
            clipping.borderBottomRightRadius, clipping.borderBottomLeftRadius]
            .some(radius => radius.split(/\s+/).some(value => parseFloat(value) !== 0))) return false
      if (clipX) {
        const edge = box.left + ancestor.clientLeft * sx
        left = Math.max(left, edge)
        right = Math.min(right, edge + ancestor.clientWidth * sx)
      }
      if (clipY) {
        const edge = box.top + ancestor.clientTop * sy
        top = Math.max(top, edge)
        bottom = Math.min(bottom, edge + ancestor.clientHeight * sy)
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

export function renderedProblems(records, readText, mountNoticeText = '') {
  const normalize = text => text.replace(/\s+/g, ' ').trim()
  const problems = []
  for (const { selector, figure, excludeFigures, segments, mountNotice } of records) {
    const nodes = document.querySelectorAll(selector)
    const node = nodes[figure ?? 0]
    if (!node || !node.getClientRects().length) {
      problems.push('Missing rendered record: ' + selector)
      continue
    }
    if (mountNotice) {
      const expected = mountNotice.pending ?? mountNotice.fallback
      if (normalize(mountNoticeText) !== expected) {
        problems.push(`${selector}: missing rendered mount notice ${JSON.stringify(expected)}`)
      }
    }
    const remaining = [normalize(readText(node, excludeFigures))]
    for (const segment of [...segments].sort((a, b) => b.length - a.length)) {
      const index = remaining.findIndex(candidate => candidate.includes(segment))
      if (index < 0) {
        problems.push(`${selector}: missing rendered segment ${JSON.stringify(segment)}`)
        continue
      }
      const candidate = remaining[index]
      const start = candidate.indexOf(segment)
      remaining.splice(index, 1, candidate.slice(0, start), candidate.slice(start + segment.length))
    }
  }
  return problems
}

async function contrastCheck(page) {
  const contrast = auditContrast(await page.evaluate(visibleText))
  requireState(contrast.pass, 'Text contrast', contrast.failures)
}

export async function checkPineAccent(page, theme) {
  const tokens = await page.evaluate(() => {
    const style = getComputedStyle(document.documentElement)
    return Object.fromEntries(['--color-accent', '--color-focus', '--color-border-selected']
      .map(token => [token, style.getPropertyValue(token).trim()]))
  })
  const expected = theme === 'dark' ? '#83bc66' : '#356d1c'
  requireState(Object.values(tokens).every(value => value === expected),
    'Pine accent tokens for ' + theme + ' must equal ' + expected, tokens)
}

export async function demoCheck(page, lang, disabled, blocks) {
  await page.evaluate(() => document.querySelector('#demo-root').scrollIntoView({ block: 'center', behavior: 'instant' }))
  await waitFor(() => page.evaluate(() => Boolean(window.PVHVDemo || document.querySelector('#demo-root .pvhv-demo-fallback'))),
    'WebGL2 demo or fallback', page.signal)
  const state = await page.evaluate(() => {
    const root = document.querySelector('#demo-root')
    return {
      boot: Boolean(window.__PVHV_DEMO_BOOT__),
      slot: Boolean(root.querySelector('.slot-box')),
      mounted: Boolean(root.querySelector('.pvhv-demo')),
      fallback: root.querySelector('.pvhv-demo-fallback[role="status"]')?.innerText,
    }
  })
  requireState(!state.slot && state.mounted, 'Demo mount', state)
  if (disabled || !state.boot) {
    // These phrases come from the language-specific no-WebGL2 notices in demo.js.
    const phrase = lang === 'ko' ? '이 브라우저는 지원하지 않습니다.' : 'which this browser does not provide.'
    requireState(!state.boot && state.fallback?.includes(fallbackMarker) && state.fallback.endsWith(phrase),
      'Localized WebGL2 fallback', state)
    return
  }
  requireState(!state.fallback, 'Demo startup error', state)
  const checkScene = async scene => {
    const reading = await page.evaluate(async name => {
      const api = window.PVHVDemo
      if (name === 'blocks') await api.setScene(name)
      await api.ready
      return {
        state: api.getState(),
        canvas: Boolean(document.querySelector('#demo-root canvas')),
        error: document.querySelector('#demo-root .pvhv-demo-fallback[role="status"]')?.innerText,
        stats: api.readCanvasStats(),
      }
    }, scene)
    requireState(reading.canvas && !reading.error && reading.state.scene === scene && !reading.state.loading &&
      !reading.state.failed && reading.stats.nonBackground > 0 && reading.stats.distinctColors > 1,
    'Demo frame for ' + scene, reading)
  }
  await checkScene('chess')
  if (blocks) await checkScene('blocks')
}

async function zoomCheck(page, width) {
  const buttons = await page.evaluate(() => [...document.querySelectorAll('.pk-zoom-button')]
    .map(button => ({ hidden: button.hidden, display: getComputedStyle(button).display })))
  requireState(buttons.length === 3 && buttons.every(button =>
    !button.hidden && (button.display === 'none') === (width === 1440)), 'Zoom button visibility', buttons)
  if (width !== 390) return
  for (let index = 0; index < buttons.length; index++) {
    const read = async () => page.evaluate(i => {
      const button = document.querySelectorAll('.pk-zoom-button')[i]
      const frame = button.parentElement.querySelector('.pk-figure-frame')
      button.click()
      return { pressed: button.getAttribute('aria-pressed'), label: frame.getAttribute('aria-label'),
        region: frame.getAttribute('role'), tabindex: frame.getAttribute('tabindex'),
        width: frame.clientWidth, scroll: frame.scrollWidth }
    }, index)
    const zoomed = await read()
    requireState(zoomed.pressed === 'true' && zoomed.label && zoomed.region === 'region' &&
      zoomed.tabindex === '0' && zoomed.scroll > zoomed.width, 'Enlarged figure', zoomed)
    const fitted = await read()
    requireState(fitted.pressed === 'false' && fitted.label === null && fitted.region === null &&
      fitted.tabindex === null && fitted.scroll === fitted.width, 'Fitted figure', fitted)
  }
}

async function matrixPage(page, url, lang, theme, width, file, records, blocks) {
  await page.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(${installRenderedAudit})(${readRenderedText}, ${renderedProblems})`,
  })
  await page.navigate(url)
  await demoCheck(page, lang, false, false)
  const state = await page.evaluate(async () => {
    await document.fonts.ready
    const toggle = document.querySelector('[data-pk="theme-toggle"]')
    return {
      lang: document.documentElement.lang,
      theme: document.documentElement.dataset.theme,
      width: document.documentElement.scrollWidth,
      inner: innerWidth,
      open: document.querySelector('#abstract details').open,
      themeLabel: toggle.textContent.trim(),
      themePressed: toggle.getAttribute('aria-pressed'),
    }
  })
  requireState(state.lang === lang && state.theme === theme && state.width <= state.inner && !state.open, 'Page state', state)
  requireState(state.themeLabel === (lang === 'ko' ? '다크 테마' : 'Dark theme') &&
    state.themePressed === String(theme === 'dark'), 'Theme toggle name and pressed state', state)
  await checkPineAccent(page, theme)
  await contrastCheck(page)
  const fonts = await paperFonts(page)
  requireState(fonts.pass, 'Rendered font glyphs', fonts)
  await checkMethodPanels(page, theme)
  const height = file ? await capture(page, width, file) : undefined

  // The closed abstract details and the sr-only skip link are intentionally hidden.
  // Open the abstract and focus the skip link so both pass the same visibility check.
  await page.evaluate(() => { document.querySelector('#abstract details').open = true })
  await contrastCheck(page)
  await page.evaluate(() => document.querySelector('a[href="#main"]').focus())
  const problems = await page.evaluate(expected => window.__pvhvAuditContent(expected), records)
  requireState(!problems.length, 'Rendered content', problems)
  await zoomCheck(page, width)
  if (blocks) await demoCheck(page, lang, false, true)
  return height
}

export async function checkLanguageRace(first, second, en, ko) {
  await first.navigate(en + '?lang=en')
  await second.navigate(en)
  await second.evaluate(() => localStorage.setItem('ws-lang', 'ko'))
  const english = en + '?theme=light'
  const korean = ko + '?theme=light'
  let paused
  let reachedKorean = false
  let returnedToEnglish = false
  first.events.set('Fetch.requestPaused', event => { paused = event })
  first.events.set('Page.frameNavigated', ({ frame }) => {
    if (frame.parentId) return
    if (frame.url === korean) reachedKorean = true
    if (frame.url === english && reachedKorean) returnedToEnglish = true
  })
  try {
    try {
      await first.send('Fetch.enable', { patterns: [{ urlPattern: korean, resourceType: 'Document' }] })
      await first.evaluate(url => { setTimeout(() => location.assign(url), 0) }, english)
      await waitFor(() => paused, 'the saved Korean navigation request', first.signal)
      requireState(paused.request.url === korean, 'Paused Korean request', paused.request.url)
      await second.evaluate(() => localStorage.setItem('ws-lang', 'en'))
      await first.send('Fetch.continueRequest', { requestId: paused.requestId })
    } finally {
      first.events.delete('Fetch.requestPaused')
      // Disabling Fetch releases any paused request on failure. Browser teardown releases it on abort.
      if (!first.signal.aborted) await first.send('Fetch.disable')
    }
    await waitFor(() => returnedToEnglish, 'the English navigation after Korean', first.signal)
    await first.waitAt(english)
    requireState(await first.evaluate(() => document.documentElement.lang) === 'en', 'Language saved during redirect')
  } finally {
    first.events.delete('Page.frameNavigated')
  }
}

async function runChecks(cdp, origin, shots, version, records, commit) {
  let count = 0
  const files = []
  const check = async (label, audit) => {
    await withPages(cdp, audit)
    console.log('PASS ' + label)
    count++
  }

  for (const [lang, route] of routes) {
    for (const scheme of ['light', 'dark']) {
      for (const width of [1440, 390]) {
        const name = `${lang}-${scheme}-${width}.png`
        const file = shots && path.join(shots, name)
        await check(name, async open => {
          const height = await matrixPage(await open(width), origin + route + '?theme=' + scheme,
            lang, scheme, width, file, records[lang], lang === 'en' && scheme === 'light' && width === 1440)
          if (file) {
            const bytes = await readFile(file)
            files.push({ name, width, height, sha256: createHash('sha256').update(bytes).digest('hex') })
          }
        })
      }
    }
  }

  const en = origin + mount
  const ko = en + 'ko/'
  const visit = (label, at, expected, audit = async () => {}) => check(label, async open => {
    const page = await open(390)
    await page.navigate(at, expected)
    await audit(page)
  })
  const query = '?lang=ko&theme=dark#method'
  await visit('Explicit Korean', en + '?lang=ko', ko + '?lang=ko')
  await visit('Explicit Korean preserves theme and fragment', en + query, ko + query, async page => {
    requireState(await page.evaluate(() => document.documentElement.dataset.theme) === 'dark', 'Pinned dark theme')
  })
  await visit('Explicit English on Korean', ko + '?lang=en', en + '?lang=en')
  await check('Saved language and explicit English', async open => {
    const page = await open(390)
    await page.navigate(en)
    await page.evaluate(() => localStorage.setItem('ws-lang', 'ko'))
    await page.navigate(en, ko)
    await page.navigate(en + '?lang=en')
  })
  await check('English saved during the Korean redirect', async open => {
    await checkLanguageRace(await open(390), await open(390), en, ko)
  })
  await visit('English twin retains theme and fragment and saves preference', ko + '?theme=dark#method',
    ko + '?theme=dark#method', async page => {
      await clickControl(page, languageLink)
      await page.waitAt(en + '?lang=en&theme=dark#method')
      requireState(await page.evaluate(() => localStorage.getItem('ws-lang')) === 'en', 'Saved English preference')
    })
  await check('Legacy dark theme migration', async open => {
    const page = await open(390)
    await page.navigate(en)
    await page.evaluate(() => {
      localStorage.removeItem('paper-kit-theme')
      localStorage.setItem('ws-theme', 'dark')
    })
    await page.navigate(en)
    requireState(await page.evaluate(() => document.documentElement.dataset.theme === 'dark' &&
      localStorage.getItem('paper-kit-theme') === 'dark'), 'Migrated legacy theme')
  })

  for (const [lang, route] of routes) {
    await check(`${lang} fragments and BibTeX copy`, async open => {
      const page = await open(390)
      for (const id of anchors) {
        await page.navigate(origin + route + '#' + id)
        await waitFor(() => page.evaluate(anchor => {
          const target = document.getElementById(anchor)
          const rect = target?.getBoundingClientRect()
          return rect && getComputedStyle(target).visibility === 'visible' &&
            rect.width > 0 && rect.right > 0 && rect.left < innerWidth &&
            rect.bottom > 0 && rect.top < innerHeight
        }, id), 'visible #' + id, cdp.signal)
      }
      await clickControl(page, '[data-pk="bibtex-copy"]')
      await waitFor(() => page.evaluate(() => {
        const status = document.querySelector('[data-pk="bibtex-status"]')
        return status.textContent === status.closest('pk-bibtex').dataset.copied
      }), 'BibTeX copy success status', cdp.signal)
    })
  }
  if (shots) return { count, report: { commit, chrome: version, files } }
  return { count }
}

async function main() {
  const shots = await outputArgument(process.argv.slice(2), '--shots', 'browser_check')
  const chrome = await chromePath()
  const abort = new AbortController()
  const interrupt = signal => abort.abort(new Error('Interrupted by ' + signal))
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', interrupt)
  let server
  try {
    const commit = await siteCommit()
    const files = await committedFiles(commit)
    for (const file of ['index.html', 'ko/index.html']) {
      if (!files.get(file).equals(await readFile(path.join(root, 'docs', file)))) {
        throw new Error('Working HTML differs from the browser commit: docs/' + file)
      }
    }
    const records = await loadExpectedSegments(abort.signal)
    await withEvidenceDirectory(shots, async () => {
      server = await startStaticServer(files)
      const origin = 'http://127.0.0.1:' + server.address().port
      const { count, report } = await withChrome(chrome, abort.signal,
        (cdp, version) => runChecks(cdp, origin, shots, version, records, commit),
        ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'])
      await withChrome(chrome, abort.signal, async cdp => {
        for (const [lang, route] of routes) {
          await withPages(cdp, async open => {
            const page = await open(390)
            await page.navigate(origin + route + '?theme=light')
            await demoCheck(page, lang, true, false)
          })
          console.log('PASS ' + lang + ' localized no-WebGL2 fallback')
        }
      }, ['--disable-3d-apis'])
      if (report) {
        const pending = path.join(shots, '.shots.json')
        await writeFile(pending, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
        await rename(pending, path.join(shots, 'shots.json'))
      }
      console.log(`BROWSER: PASS (${count + routes.length} checks)`)
    })
  } finally {
    if (server) await stopServer(server)
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error.stderr?.trim() || error.message)
    console.error('BROWSER: FAIL')
    process.exitCode = 1
  })
}
