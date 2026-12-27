// Functional-regression scenarios (54 for Puppeteer, 65 for Playwright) run against one library build in one browser.
// usage: node scenarios.mjs <importName> <pptr|pw> <chromePath> <portA> <portB>
//   portA = fixture site 127.0.0.1:<portA>, portB = fixture site localhost:<portB> (a different site -> OOPIF);
//   both are served by the test runner. The patch mode comes from REBROWSER_PATCHES_RUNTIME_FIX_MODE.
// Run under a display. Prints one JSON object {lib, mode, product, results:[{name,status,ms,error?,value?}]}.
// Exit code: 0 normally (even when scenarios fail), 2 if the browser cannot launch, 64 on bad usage.
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

const [lib, family, executablePath, portAArg, portBArg] = process.argv.slice(2)
if (!lib || !['pptr', 'pw'].includes(family) || !executablePath || !portAArg || !portBArg) {
  console.error('usage: node scenarios.mjs <importName> <pptr|pw> <chromePath> <portA> <portB>')
  process.exit(64)
}
const pptr = family === 'pptr'
const ports = { A: +portAArg, B: +portBArg }
const mode = process.env.REBROWSER_PATCHES_RUNTIME_FIX_MODE || 'default'

const sleep = ms => new Promise(r => setTimeout(r, ms))
const WATCHDOG_MS = 6 * 60 * 1000
const DEFAULT_TIMEOUT = 15000
// optional debugging aid: SCEN_ONLY=name1,name2 runs just those scenarios
const ONLY = process.env.SCEN_ONLY ? process.env.SCEN_ONLY.split(',') : null

const results = []
const unhandled = []
const note = e => { if (unhandled.length < 5) unhandled.push(String((e && e.message) || e).slice(0, 200)) }
// a patched library that can't learn a context id quietly asks the page, which notices, and says so once
let fallback
const { warn } = console
console.warn = (...args) => {
  if (String(args[0]).includes('falling back to a binding handshake')) fallback = true
  warn(...args)
}
process.on('unhandledRejection', note)
process.on('uncaughtException', note)

// ---- process-tree helpers (only descendants of THIS node process are ever signalled) ----
function descendants(root = process.pid) {
  const kids = new Map()
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue
    try {
      const stat = fs.readFileSync(`/proc/${d}/stat`, 'utf8')
      const ppid = +stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]
      if (!kids.has(ppid)) kids.set(ppid, [])
      kids.get(ppid).push(+d)
    } catch {}
  }
  const out = []
  const stack = [root]
  while (stack.length) for (const c of kids.get(stack.pop()) || []) { out.push(c); stack.push(c) }
  return out
}
function killTree() {
  try { for (const pid of descendants()) { try { process.kill(pid, 'SIGKILL') } catch {} } } catch {}
}

const urlA = p => `http://127.0.0.1:${ports.A}/${p}`

// ---- assertion helpers ----
class NotApplicable extends Error {}
const eq = (actual, expected, label = 'value') => {
  if (actual !== expected) throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}
const check = (cond, msg) => { if (!cond) throw new Error(msg) }
// Poll an async probe until it returns a truthy value; exceptions from the probe count as "not yet".
async function poll(fn, ms = 6000, step = 100) {
  const end = Date.now() + ms
  let last
  while (Date.now() < end) {
    try { const v = await fn(); if (v) return v; last = v } catch (e) { last = e }
    await sleep(step)
  }
  throw new Error('poll timed out; last=' + String((last && last.message) || last))
}

// The files in a zip archive, from its central directory.
function * unzip(buf) {
  let at = buf.readUInt32LE(buf.lastIndexOf('PK\x05\x06') + 16)
  while (buf.readUInt32LE(at) === 0x02014b50) {
    const [method, size, nameLength, extra, comment, local] = [buf.readUInt16LE(at + 10), buf.readUInt32LE(at + 20), buf.readUInt16LE(at + 28), buf.readUInt16LE(at + 30), buf.readUInt16LE(at + 32), buf.readUInt32LE(at + 42)]
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28)
    const data = buf.subarray(start, start + size)
    yield [buf.toString('utf8', at + 46, at + 46 + nameLength), method ? zlib.inflateRawSync(data) : data]
    at += 46 + nameLength + extra + comment
  }
}

// ---- API-family adapter ----
let browser, context
const adapter = pptr
  ? {
      async launch(mod) {
        const api = mod.default?.launch ? mod.default : mod
        browser = await api.launch({ executablePath, headless: false, defaultViewport: null, args: ['--no-sandbox', '--disable-dev-shm-usage'] })
        return browser.version()
      },
      // the same page through two connections: in the browser that opened it, and in one that comes later
      async openTwice(mod) {
        const api = mod.default?.connect ? mod.default : mod
        const join = () => api.connect({ browserWSEndpoint: browser.wsEndpoint(), defaultViewport: null })
        return { page: await browser.newPage(), join, pages: joined => joined.pages(), leave: joined => joined.disconnect(), close: () => {} }
      },
      connected: () => browser.connected ?? browser.isConnected?.() ?? true,
      newPage: () => browser.newPage(),
      pages: async () => Promise.race([browser.pages(), sleep(3000).then(() => [])]),
      browserCdp: async () => { const s = await browser.target().createCDPSession(); return s },
      workerEvent: 'workercreated',
      addInitScript: (page, fn) => page.evaluateOnNewDocument(fn),
      waitForFunction: (page, fn, timeout) => page.waitForFunction(fn, { timeout }),
      async interceptAll(page, onRequest) {
        await page.setRequestInterception(true)
        page.on('request', r => { onRequest(); r.continue() })
      },
      popup: page => new Promise(r => page.once('popup', r)),
    }
  : {
      async launch(mod) {
        const chromium = mod.chromium || mod.default?.chromium
        browser = await chromium.launch({ executablePath, headless: false, args: ['--no-sandbox', '--disable-dev-shm-usage'] })
        const product = browser.version()
        context = await browser.newContext({ viewport: null })
        return product
      },
      async openTwice(mod) {
        const chromium = mod.chromium || mod.default?.chromium
        const port = await new Promise(resolve => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)) }) })
        const own = await chromium.launchPersistentContext('', { executablePath, headless: false, viewport: null, args: ['--no-sandbox', '--disable-dev-shm-usage', `--remote-debugging-port=${port}`] })
        const join = () => chromium.connectOverCDP(`http://127.0.0.1:${port}`)
        return { page: await own.newPage(), join, pages: joined => joined.contexts()[0].pages(), leave: joined => joined.close(), close: () => own.close() }
      },
      connected: () => browser.isConnected?.() ?? true,
      newPage: () => context.newPage(),
      pages: async () => context.pages(),
      browserCdp: () => browser.newBrowserCDPSession(),
      workerEvent: 'worker',
      addInitScript: (page, fn) => page.addInitScript(fn),
      waitForFunction: (page, fn, timeout) => page.waitForFunction(fn, null, { timeout }),
      async interceptAll(page, onRequest) {
        await page.route('**/*', r => { onRequest(); r.continue().catch(() => {}) })
      },
      popup: page => page.waitForEvent('popup', { timeout: 8000 }),
    }

// ---- scenario runner ----
async function closeWithin(p, ms = 4000) {
  await Promise.race([Promise.resolve().then(() => p.close({ runBeforeUnload: false })).catch(() => {}), sleep(ms)])
}
async function runScenario(name, fn, { timeout = DEFAULT_TIMEOUT } = {}) {
  if (ONLY && !ONLY.includes(name)) return
  const t0 = Date.now()
  const rec = { name }
  if (!adapter.connected()) {
    results.push({ name, status: 'fail', ms: 0, error: 'browser disconnected' })
    return
  }
  let baseline = new Set()
  try { baseline = new Set(await adapter.pages()) } catch {}
  let timer
  const work = (async () => {
    const page = await adapter.newPage()
    return fn(page)
  })()
  work.catch(() => {})
  try {
    const out = await Promise.race([
      work,
      new Promise((_, rej) => { timer = setTimeout(() => rej(Object.assign(new Error(`scenario timeout after ${timeout}ms`), { isTimeout: true })), timeout) }),
    ])
    if (fallback) {
      fallback = false
      throw new Error('the library used the binding handshake, which the page can notice')
    }
    rec.status = 'ok'
    if (out !== undefined) rec.value = out
  } catch (e) {
    if (e instanceof NotApplicable) { rec.status = 'n-a'; rec.error = e.message }
    else if (e && e.isTimeout) { rec.status = 'timeout'; rec.error = e.message }
    else { rec.status = 'fail'; rec.error = String((e && e.message) || e).split('\n')[0].slice(0, 500) }
  } finally {
    clearTimeout(timer)
  }
  rec.ms = Date.now() - t0
  results.push(rec)
  // close this scenario's page(s), including popups; a page that will not close is abandoned
  try {
    const now = await adapter.pages()
    await Promise.all(now.filter(p => !baseline.has(p)).map(p => closeWithin(p)))
  } catch {}
}

// ---- main ----
let finished = false
let productName = null
function finish(code, extra = {}) {
  if (finished) return
  finished = true
  const out = { lib, mode, product: productName, results, ...extra }
  if (unhandled.length) out.unhandled = unhandled
  console.log(JSON.stringify(out))
  killTree()
  process.exit(code)
}
setTimeout(() => finish(0, { watchdog: true }), WATCHDOG_MS)

let mod
try {
  mod = await import(lib)
  productName = await adapter.launch(mod)
} catch (e) {
  console.error('LAUNCH FAILED', String((e && e.stack) || e).slice(0, 1500))
  finish(2, { launchError: String((e && e.message) || e).split('\n')[0].slice(0, 500) })
}

// 1
await runScenario('evaluate-basic', async page => {
  await page.goto(urlA('main.html'))
  eq(await page.evaluate(() => 1 + 1), 2)
})

// 2 (reads a main-world JS global on purpose)
await runScenario('evaluate-main-world-global', async page => {
  await page.goto(urlA('main.html'))
  eq(await page.evaluate(() => window.pageVar), 42, 'window.pageVar (main-world global)')
})

// 3
await runScenario('dom-read', async page => {
  await page.goto(urlA('main.html'))
  eq(await page.$eval('#title', el => el.textContent), 'Hello Scen')
})

// 4
await runScenario('setContent', async page => {
  await page.setContent('<p id=x>hi</p>')
  eq(await page.$eval('#x', el => el.textContent), 'hi')
})

// 5
await runScenario('click', async page => {
  await page.goto(urlA('main.html'))
  await page.click('#btn')
  eq(await page.$eval('#btn', el => el.getAttribute('data-clicked')), 'yes', 'data-clicked')
})

// 6 (Playwright: fill sets the value directly; pressSequentially types key by key)
await runScenario('type-fill', async page => {
  await page.goto(urlA('main.html'))
  if (pptr) {
    await page.type('#inp', 'hello')
    await page.type('#inp2', 'world')
  } else {
    await page.fill('#inp', 'hello')
    await page.locator('#inp2').pressSequentially('world')
  }
  eq(await page.$eval('#inp', el => el.value), 'hello', '#inp.value')
  eq(await page.$eval('#inp2', el => el.value), 'world', '#inp2.value')
})

// 7
await runScenario('waitForSelector-delayed', async page => {
  await page.goto(urlA('delayed.html'))
  const t0 = Date.now()
  const handle = await page.waitForSelector('#late', { timeout: 8000 })
  const waited = Date.now() - t0
  check(handle, 'waitForSelector returned null')
  eq(await page.$eval('#late', el => el.textContent), 'late-ok')
  return { waitedMs: waited }
})

// 8 (Puppeteer issue #129 class)
await runScenario('waitForFunction-across-navigation', async page => {
  await page.goto(urlA('main.html'))
  let settled = false
  const w = adapter.waitForFunction(page, () => document.title === 'second', 10000)
  w.then(() => { settled = true }, () => {})
  await sleep(400)
  check(!settled, 'waitForFunction resolved before the navigation')
  await page.goto(urlA('second.html'))
  await w
  eq(await page.evaluate(() => document.title), 'second')
})

// 9
await runScenario('evaluate-after-navigation', async page => {
  await page.goto(urlA('main.html'))
  await page.goto(urlA('second.html'))
  eq(await page.evaluate(() => document.getElementById('title').textContent), 'Second Page')
})

// 10 (issue #97 class)
await runScenario('long-evaluate-5s', async page => {
  await page.goto(urlA('main.html'))
  eq(await page.evaluate(() => new Promise(r => setTimeout(() => r('done-5s'), 5000))), 'done-5s')
}, { timeout: 25000 })

// 11
await runScenario('concurrent-evaluates', async page => {
  await page.goto(urlA('main.html'))
  const out = await Promise.all([0, 1, 2, 3, 4].map(i =>
    page.evaluate(n => new Promise(r => setTimeout(() => r(n * 2), 50 * (5 - n))), i)))
  eq(JSON.stringify(out), '[0,2,4,6,8]', 'results')
})

const FRAME_EXPECT = o => `${o}|frame-ok`
async function frameOf(page, selector) {
  const handle = await page.waitForSelector(selector, { timeout: 8000 })
  return poll(() => handle.contentFrame(), 6000)
}
const readFrame = frame => frame.evaluate(() =>
  document.getElementById('origin').textContent + '|' + document.getElementById('fid').textContent)

// 12
await runScenario('iframe-same-origin', async page => {
  await page.goto(urlA('iframes.html'))
  const frame = await frameOf(page, '#same')
  const v = await poll(async () => { const r = await readFrame(frame); return r.startsWith('http') && r }, 6000)
  eq(v, FRAME_EXPECT(`http://127.0.0.1:${ports.A}`), 'frame DOM')
})

// 13 (cross-site child frame, rendered out-of-process under site isolation)
await runScenario('iframe-cross-site-oopif', async page => {
  await page.goto(urlA('iframes.html'))
  const frame = await frameOf(page, '#cross')
  const v = await poll(async () => { const r = await readFrame(frame); return r.startsWith('http') && r }, 6000)
  eq(v, FRAME_EXPECT(`http://localhost:${ports.B}`), 'frame DOM')
  // sanity: the fixture must really produce an out-of-process iframe target
  let oopif = null
  try {
    const s = await adapter.browserCdp()
    const { targetInfos } = await s.send('Target.getTargets')
    oopif = targetInfos.some(t => t.type === 'iframe' && t.url.includes(`localhost:${ports.B}`))
    await s.detach().catch(() => {})
  } catch {}
  check(oopif !== false, 'fixture invalid: cross-site frame is not an out-of-process iframe target')
  return { oopifTarget: oopif }
})

// 14
await runScenario('worker-evaluate', async page => {
  const workers = []
  page.on(adapter.workerEvent, w => workers.push(w))
  await page.goto(urlA('worker.html'))
  const w = await poll(() => workers[0] || page.workers()[0], 6000)
  eq(await w.evaluate(() => self.location.pathname + '|' + self.workerComputed), '/worker.js|42', 'worker value')
})

// 15
await runScenario('exposeFunction-called-by-page', async page => {
  await page.exposeFunction('nodeAdd', (a, b) => a + b)
  await page.goto(urlA('expose.html'))
  await page.click('#go')
  const v = await poll(async () => (await page.$eval('#out', el => el.textContent)) || false, 6000)
  eq(v, '5', '#out text')
})

// 16
await runScenario('init-script', async page => {
  await adapter.addInitScript(page, () => {
    const mark = () => { document.documentElement.dataset.init = '1' }
    if (document.documentElement) mark()
    else {
      const mo = new MutationObserver(() => { if (document.documentElement) { mo.disconnect(); mark() } })
      mo.observe(document, { childList: true })
    }
  })
  await page.goto(urlA('init.html'))
  eq(await page.$eval('html', el => el.dataset.init + '|' + el.dataset.initSeen), '1|1', 'data-init | seen-by-page-script')
})

// 17 (issue #118 class)
await runScenario('request-events', async page => {
  const urls = []
  page.on('request', r => urls.push(r.url()))
  await page.goto(urlA('events.html'))
  check(urls.length >= 1, 'no request events')
  check(urls.some(u => u.endsWith('/img.png')), 'no request event for img.png')
  check(urls.some(u => u.endsWith('/ext.js')), 'no request event for ext.js')
  return { requests: urls.length }
})

// 18
await runScenario('request-interception', async page => {
  let n = 0
  await adapter.interceptAll(page, () => { n++ })
  await page.goto(urlA('events.html'))
  eq(await page.$eval('#title', el => el.textContent), 'Events Page')
  eq(await page.$eval('html', el => el.getAttribute('data-ext')), '1', 'subresource script ran')
  check(n >= 3, `only ${n} intercepted requests`)
  return { intercepted: n }
})

// 19
await runScenario('popup-window-open', async page => {
  await page.goto(urlA('popup.html'))
  const popupP = adapter.popup(page)
  await page.click('#open')
  const popup = await popupP
  check(popup, 'popup event gave no page')
  const v = await poll(async () => (await popup.$eval('#title', el => el.textContent)) || false, 6000)
  eq(v, 'Popup Page')
})

// 20
await runScenario('reload-then-evaluate', async page => {
  await page.goto(urlA('reload.html'))
  eq(await page.evaluate(() => document.getElementById('loads').textContent), '1', 'loads before reload')
  await page.reload()
  eq(await page.evaluate(() => document.getElementById('loads').textContent), '2', 'loads after reload')
})

// 21
await runScenario('elementHandle-evaluate', async page => {
  await page.goto(urlA('main.html'))
  const handle = await page.$('#title')
  check(handle, '$("#title") returned null')
  eq(await handle.evaluate(el => el.tagName), 'H1')
})

if (pptr) {
  // 22 (Puppeteer only)
  await runScenario('isolatedRealm-evaluate', async page => {
    await page.goto(urlA('main.html'))
    const frame = page.mainFrame()
    if (typeof frame.isolatedRealm !== 'function') throw new NotApplicable('frame.isolatedRealm not present')
    eq(await frame.isolatedRealm().evaluate(() => document.title), 'first', 'document.title via isolatedRealm')
  })
} else {
  // 22 (Playwright only; issue #81: export, then restore several origins)
  await runScenario('storageState', async page => {
    await page.goto(urlA('main.html'))
    await page.evaluate(() => localStorage.setItem('scen-key', 'scen-val'))
    const state = await page.context().storageState()
    const origin = (state.origins || []).find(o => o.origin === `http://127.0.0.1:${ports.A}`)
    check(origin, `storageState has no origin entry for 127.0.0.1:${ports.A}: ${JSON.stringify(state.origins)}`)
    const item = origin.localStorage.find(i => i.name === 'scen-key')
    eq(item && item.value, 'scen-val', 'storageState localStorage scen-key')
    // restore several origins into a new context (issue #81: this hung in alwaysIsolated mode)
    const restored = await browser.newContext({
      viewport: null,
      storageState: {
        cookies: [],
        origins: [
          { origin: `http://127.0.0.1:${ports.A}`, localStorage: [{ name: 'k', value: 'A' }] },
          { origin: `http://localhost:${ports.B}`, localStorage: [{ name: 'k', value: 'B' }] },
        ],
      },
    })
    try {
      const p = await restored.newPage()
      await p.goto(urlA('main.html'))
      eq(await p.evaluate(() => localStorage.getItem('k')), 'A', 'restored localStorage on site A')
      await p.goto(`http://localhost:${ports.B}/main.html`)
      eq(await p.evaluate(() => localStorage.getItem('k')), 'B', 'restored localStorage on site B')
    } finally {
      await restored.close().catch(() => {})
    }
  })
}

// 23 (issue #129 class, the selector flavour)
await runScenario('waitForSelector-across-navigation', async page => {
  await page.goto(urlA('main.html'))
  let settled = false
  const wait = page.waitForSelector('h1[data-page="second"]', { timeout: 10000 })
  wait.then(() => { settled = true }, () => {})
  await sleep(400)
  check(!settled, 'waitForSelector resolved before the navigation')
  await page.goto(urlA('second.html'))
  check(await wait, 'waitForSelector returned null')
})

// 24 (issue #86 class: an in-process child frame without its own URL)
await runScenario('iframe-srcdoc', async page => {
  await page.goto(urlA('iframes.html'))
  const frame = await frameOf(page, '#srcdoc')
  const v = await poll(async () => { const r = await readFrame(frame); return r.startsWith('srcdoc') && r }, 6000)
  eq(v, FRAME_EXPECT('srcdoc'), 'frame DOM')
})

// 25 (issues #100, #116: the page reassigns the global `self`)
await runScenario('page-reassigns-self', async page => {
  await page.goto(urlA('self-reassigned.html'))
  eq(await page.evaluate(() => document.getElementById('title').textContent), 'Self Reassigned')
  check(await page.waitForSelector('#title', { timeout: 8000 }), 'waitForSelector returned null')
})

// 26 (issue #59: the page turns `self` into a throwing getter, like LavaMoat on MetaMask pages)
await runScenario('page-scuttles-self', async page => {
  await page.goto(urlA('self-scuttled.html'))
  eq(await page.evaluate(() => document.getElementById('title').textContent), 'Self Scuttled')
  check(await page.waitForSelector('#title', { timeout: 8000 }), 'waitForSelector returned null')
})

// 27 (issues #97, #115: frames attaching and detaching must not destroy the main frame's pending evaluate)
await runScenario('iframe-churn-long-evaluate', async page => {
  await page.goto(urlA('churn.html'))
  const long = page.evaluate(() => new Promise(r => setTimeout(() => r('long-ok'), 5000)))
  for (let i = 0; i < 20; i++) {
    eq(await page.evaluate(() => document.getElementById('title').textContent), 'Churn', `short evaluate #${i}`)
    await sleep(100)
  }
  eq(await long, 'long-ok', 'long evaluate')
}, { timeout: 25000 })

// 28 (issue #69: the page calls the exposed function while the document is still loading)
await runScenario('exposeFunction-called-on-load', async page => {
  await page.exposeFunction('nodeAdd', (a, b) => a + b)
  await page.goto(urlA('expose-early.html'))
  const v = await poll(async () => (await page.$eval('#out', el => el.textContent)) || false, 6000)
  eq(v, '5', '#out text')
})

// 29 (issue #69: the exposed function must survive a reload)
await runScenario('exposeFunction-after-reload', async page => {
  await page.exposeFunction('nodeAdd', (a, b) => a + b)
  await page.goto(urlA('expose.html'))
  await page.click('#go')
  eq(await poll(async () => (await page.$eval('#out', el => el.textContent)) || false, 6000), '5', '#out before reload')
  await page.reload()
  await page.click('#go')
  eq(await poll(async () => (await page.$eval('#out', el => el.textContent)) || false, 6000), '5', '#out after reload')
})

// 30 (the page keeps a reference, removes the exposed function from the global and calls it while still loading)
await runScenario('exposeFunction-removed-from-window', async page => {
  await page.exposeFunction('nodeAdd', (a, b) => a + b)
  await page.goto(urlA('expose-detached.html'))
  const v = await poll(async () => (await page.$eval('#out', el => el.textContent)) || false, 6000)
  eq(v, '5|undefined', '#out text')
})

// 31 (a frame inside an out-of-process iframe, in the same process as that iframe, belongs to the iframe's session)
await runScenario('iframe-nested-in-oopif', async page => {
  await page.goto(urlA('oopif-nested.html'))
  const inner = await poll(() => page.frames().find(f => f.url().endsWith('/frame.html?id=inner')), 6000)
  const v = await poll(async () => { const r = await readFrame(inner); return r.startsWith('http') && r }, 6000)
  eq(v, FRAME_EXPECT(`http://localhost:${ports.B}`), 'nested frame DOM')
  check(await inner.waitForSelector('#fid', { timeout: 5000 }), 'waitForSelector returned null in the nested frame')
})

// ---- documents the library has not touched yet: late.html records in its own attributes what it sees, in the top
// document, a same-origin child and a cross-site child, and nothing is evaluated there before the end ----
const LATE_FRAMES = 3
async function lateFrames(page) {
  await page.goto(urlA('late.html'))
  await poll(() => page.frames().length === LATE_FRAMES, 6000)
  await sleep(500)
}
async function eqInLateFrames(page, name, expected) {
  await sleep(1500)
  const got = await Promise.all(page.frames().map(f => f.$eval('html', (el, k) => el.dataset[k], name)))
  eq(JSON.stringify(got), JSON.stringify(Array(LATE_FRAMES).fill(expected)), `${name} in the top, same-origin and cross-site documents`)
}

// 32
await runScenario('exposeFunction-in-child-frames', async page => {
  await page.exposeFunction('nodeAdd', (a, b) => a + b)
  await lateFrames(page)
  await eqInLateFrames(page, 'sum', '5')
})

// 33 (exposed when the documents are already there)
await runScenario('exposeFunction-on-loaded-page', async page => {
  await lateFrames(page)
  let calls = 0
  await page.exposeFunction('nodeAdd', (a, b) => { calls++; return a + b })
  await eqInLateFrames(page, 'sum', '5')
  eq(calls, LATE_FRAMES, 'calls')
})

// 34 (the very first call in a frame is a wait: everything it needs must land in one world)
await runScenario('waitForFunction-first-in-frames', async page => {
  await page.goto(urlA('iframes.html'))
  await poll(() => page.frames().length === 4, 6000)
  await Promise.all(page.frames().map(f => adapter.waitForFunction(f, () => document.readyState === 'complete', 5000)))
})

// 35 (one poller per wait, and it stops with the wait; the counter is an attribute, so every world sees it)
await runScenario('waitForFunction-predicate-calls', async page => {
  await page.goto(urlA('iframes.html'))
  await poll(() => page.frames().length === 4, 6000)
  const count = done => { const d = document.documentElement.dataset; d.polls = +(d.polls || 0) + 1; return done }
  const wait = (frame, done) => {
    const options = { polling: 40, timeout: 400 }
    return pptr ? frame.waitForFunction(count, options, done) : frame.waitForFunction(count, done, options)
  }
  const polls = frame => frame.$eval('html', el => +el.dataset.polls)
  const [first, second] = page.frames()
  await wait(first, true)
  await sleep(200)
  eq(await polls(first), 1, 'calls of a predicate that is true at once')
  check(await wait(second, false).then(() => false, () => true), 'the wait did not time out')
  await sleep(100)
  const calls = await polls(second)
  await sleep(300)
  eq(await polls(second), calls, 'calls after the timeout')
  return { calls }
})

// 36 (code of the caller and actions that change a field count as activity of the user: pages open popups, players and
// file choosers from there)
await runScenario('user-activation-for-actions', async page => {
  const file = process.argv[1]
  const actions = [
    ['change', 'select', () => pptr ? page.select('select', 'b') : page.selectOption('select', 'b')],
    ['focus', 'focus', () => page.focus('#text')],
    ['input', 'fill', () => pptr ? page.locator('#date').fill('2001-02-03') : page.fill('#date', '2001-02-03')],
    ['change', 'file', async () => pptr ? (await page.$('#file')).uploadFile(file) : page.setInputFiles('#file', file)],
  ]
  for (const [event, action, run] of actions) {
    await page.goto(urlA('activation.html'))
    await run()
    eq(await page.$eval('html', (el, k) => el.dataset[k], event), 'true', `user activation in the page's ${event} handler, ${action}`)
  }
  await page.goto(urlA('activation.html'))
  const chooser = pptr ? page.waitForFileChooser({ timeout: 5000 }) : page.waitForEvent('filechooser', { timeout: 5000 })
  await Promise.all([chooser, page.evaluate(() => document.querySelector('#file').click())])
})

// 37 (nobody has called the function, so the library has not touched the documents)
await runScenario('exposeFunction-removed-in-child-frames', async page => {
  const exposed = await page.exposeFunction('nodeUnused', () => {})
  await lateFrames(page)
  if (pptr) await page.removeExposedFunction('nodeUnused')
  else await exposed.dispose()
  await eqInLateFrames(page, 'exposed', 'undefined')
})

// 38 (the answer to a call of the previous document comes when the next one waits for its own, with the same call id)
await runScenario('exposeFunction-answers-own-document', async page => {
  const calls = []
  await page.exposeFunction('nodeAnswer', ticket => new Promise(resolve => calls.push(() => resolve('answer ' + ticket))))
  await page.goto(urlA('expose-ticket.html'))
  await poll(() => calls.length === 1)
  await page.reload()
  await poll(() => calls.length === 2)
  calls[0]()
  await sleep(300)
  calls[1]()
  eq(await poll(() => page.$eval('#out', el => el.textContent)), 'answer 2', 'answer in the second document')
})

// 39 (a wait that starts together with a navigation: still one poller, and it stops with the wait)
await runScenario('waitForFunction-during-navigation', async page => {
  const count = done => {
    if (!location.pathname.endsWith('/second.html')) return false
    const d = document.documentElement.dataset
    d.polls = +(d.polls || 0) + 1
    return done
  }
  const wait = done => {
    const options = { polling: 40, timeout: done ? 5000 : 500 }
    return pptr ? page.waitForFunction(count, options, done) : page.waitForFunction(count, done, options)
  }
  const polls = () => page.$eval('html', el => +(el.dataset.polls || 0))
  for (const done of [true, true, true, false, false, false]) {
    await page.goto(urlA('main.html'))
    const [ended] = await Promise.all([wait(done).then(() => true, () => false), page.goto(urlA('second.html'))])
    eq(ended, done, 'the wait ended by itself')
    await sleep(100)
    const calls = await polls()
    if (done) eq(calls, 1, 'calls of a predicate that is true at once')
    await sleep(200)
    eq(await polls(), calls, 'calls after the end')
  }
})

// 40 (code of the caller sees the page's own getters, whatever it looks like)
await runScenario('eval-on-all-in-page-world', async page => {
  await page.goto(urlA('main.html'))
  await page.addScriptTag({ content: 'Object.defineProperty(document.querySelector("#title"), "innerText", { get: () => "from the page" })' })
  eq((await page.$$eval('#title', ee => ee.map(e => e.innerText))).join(), 'from the page', 'innerText')
})

// 41 (without Runtime.enable the library needs another sign that the page has navigated)
await runScenario('coverage-resets-on-navigation', async page => {
  for (const [options, expected] of [[{}, '2'], [{ resetOnNavigation: false }, '1,2']]) {
    await page.goto('about:blank')
    await page.coverage.startCSSCoverage(options)
    for (const n of [1, 2]) {
      await page.goto(urlA('covered.html?' + n))
      await sleep(200)
    }
    const entries = await page.coverage.stopCSSCoverage()
    eq(entries.map(e => e.url.split('?')[1]).sort().join(), expected, `documents in the coverage, ${JSON.stringify(options)}`)
  }
})

// 42 (a cross-site frame changes its process while it loads; every call that arrives must get its answer all the same)
await runScenario('exposeFunction-while-frames-load', async page => {
  const seen = new Set()
  await page.exposeFunction('nodeSeen', id => { seen.add(id); return 'answered' })
  await page.goto(urlA('exposed-frames.html?top'))
  let calls = 0
  for (let i = 0; i < 12; i++) {
    await page.reload()
    await sleep(250)
    const outs = await Promise.all(page.frames().map(f => f.$eval('#out', el => [el.dataset.id, el.textContent])))
    const called = outs.filter(([id]) => seen.has(id))
    eq(called.map(([, text]) => text).join(), called.map(() => 'answered').join(), `documents that called, reload ${i}`)
    calls += called.length
  }
  // unpatched Puppeteer misses up to half of the calls
  check(calls >= (pptr ? 12 : 48), `only ${calls} calls arrived`)
  return { calls }
})

// 43 (the call counts, even though the document is gone when Node hears of it)
await runScenario('exposeFunction-then-leave', async page => {
  const seen = []
  await page.exposeFunction('nodeSeen', v => { seen.push(v) })
  for (const how of ['stay', 'redirect', 'remove']) {
    seen.length = 0
    await page.goto(urlA('exposed-frames.html?leave'))
    await sleep(300)
    await page.evaluate(how => frames[0].postMessage(how, '*'), how)
    await sleep(300)
    eq(seen.join(), how, 'calls')
  }
  seen.length = 0
  for (let i = 0; i < 5; i++) {
    await page.goto(urlA('exposed-frames.html?redirect')).catch(() => {})
    await sleep(200)
  }
  eq(seen.length, 5, 'calls of documents that call and leave in their first script')
})

// 44
await runScenario('exposeFunction-after-frame-comes-back', async page => {
  await page.exposeFunction('nodeAdd', (a, b) => a + b)
  await page.goto(urlA('second.html'))
  const child = path => poll(() => page.frames().find(f => f !== page.mainFrame() && f.url().endsWith(path)), 6000)
  const add = async frame => {
    await frame.waitForSelector('#fid', { timeout: 5000 })
    return Promise.race([frame.evaluate(() => window.nodeAdd(2, 3)), sleep(3000)])
  }
  const go = url => page.evaluate(url => {
    const frame = document.querySelector('iframe') || document.body.appendChild(document.createElement('iframe'))
    frame.src = url
  }, url)
  await go(`http://localhost:${ports.B}/frame.html?away`)
  eq(await add(await child('?away')), 5, 'answer in the cross-site document')
  await go(urlA('frame.html?back'))
  eq(await add(await child('?back')), 5, 'answer after the frame is back')
})

// 45 (the main world of a frame that moved to its own process is looked up there)
await runScenario('first-call-in-cross-site-frame', async page => {
  await page.exposeFunction('nodeUnused', () => {})
  for (let i = 0; i < 6; i++) {
    await page.goto(urlA('iframes.html'))
    const frame = page.frames().find(f => f.url().startsWith('http://localhost:'))
    const get = () => document.querySelector('#fid').textContent
    if (i % 2) await adapter.waitForFunction(frame, get, 3000)
    else eq(await frame.evaluate(get), 'frame-ok', 'text in the frame')
  }
})

// 46 (the next document may belong to another site: what was meant for this one, code or data, must not get there)
await runScenario('evaluate-stays-in-its-document', async page => {
  const mark = () => { document.documentElement.dataset.mark = 'yes' }
  let asked = 0
  for (let i = 0; i < 12; i++) {
    await page.goto(urlA('second.html'))
    const next = `http://localhost:${ports.B}/frame.html?next${i}`
    let done
    const onRequest = event => {
      if (event.url() !== next) return
      asked++
      const frame = page.frames()[1]
      const waits = i % 2 ? [adapter.waitForFunction(frame, () => document.title, 3000)] : []
      done = Promise.allSettled([frame.evaluate(mark), ...waits])
    }
    // unpatched Playwright is between the documents already when the response is there, and may take the next one
    const when = pptr && i % 4 > 1 ? 'response' : 'request'
    page.on(when, onRequest)
    await page.evaluate(([first, next]) => new Promise(resolve => {
      const frame = document.createElement('iframe')
      frame.src = first
      frame.onload = () => { frame.onload = resolve; frame.src = next }
      document.body.append(frame)
    }), [urlA('frame.html?first'), next])
    page.off(when, onRequest)
    await Promise.race([done, sleep(3000)])
    const frame = await poll(() => page.frames().find(f => f.url() === next), 6000)
    eq(await frame.$eval('html', el => el.dataset.mark || 'no'), 'no', 'mark in the next document')
  }
  eq(asked, 12, 'scripts that ran while a frame changed the site')
})

// 47 (every frame starts with an empty document: what runs in a new frame waits for its page, unless it has none)
await runScenario('evaluate-in-new-frame', async page => {
  const read = {
    evaluate: frame => frame.evaluate(() => location.href),
    $eval: frame => frame.title().then(() => frame.$eval('body', body => body.ownerDocument.location.href)),
  }
  for (const [name, get] of Object.entries(read)) {
    const asked = []
    const onAttached = frame => { asked.push(Promise.race([get(frame), sleep(5000)]).catch(e => e.message)) }
    page.on('frameattached', onAttached)
    for (let i = 0; i < 3; i++) {
      asked.length = 0
      await page.goto(urlA('iframes.html'))
      eq((await Promise.all(asked)).sort().join(), `about:srcdoc,${urlA('frame.html')},http://localhost:${ports.B}/frame.html`, name + ', documents')
    }
    const more = ['about:blank', `http://localhost:${ports.B}/frame.html?slow`, urlA('frame.html?slow')]
    asked.length = 0
    await page.evaluate(more => {
      for (const src of more) document.body.append(Object.assign(document.createElement('iframe'), { src }))
    }, more)
    await poll(() => asked.length === 3, 3000)
    eq((await Promise.all(asked)).sort().join(), [...more].sort().join(), name + ', added documents')
    page.off('frameattached', onAttached)
  }
  // an empty document that the page has filled is in use, so there is nothing to wait for
  await page.goto(urlA('second.html'))
  await page.addScriptTag({ content: `{
    const frame = document.body.appendChild(Object.assign(document.createElement('iframe'), { src: 'http://localhost:${ports.B}/frame.html?slow=1500' }))
    frame.contentDocument.body.innerHTML = '<p>placeholder</p>'
  }` })
  await poll(() => page.frames().length === 2, 1000)
  // (Puppeteer can't tell in the enableDisable mode, which touches every document itself)
  if (!pptr || mode !== 'enableDisable') eq(await page.frames()[1].evaluate(() => document.body.textContent), 'placeholder', 'text in the empty document')
  if (pptr) {
    // code that was not run in time must not run later
    await page.goto(urlA('second.html'))
    page.setDefaultTimeout(300)
    const src = urlA('frame.html?slow=1000')
    const attached = new Promise(resolve => page.once('frameattached', resolve))
    await page.evaluate(src => { document.body.append(Object.assign(document.createElement('iframe'), { src })) }, src)
    const frame = await attached
    const error = await frame.evaluate(() => { window.late = true }).then(() => 'none', e => e.message)
    check(/timed out/i.test(error), 'error of a call that waits too long: ' + error)
    await poll(() => frame.url() === src, 3000)
    await sleep(200)
    eq(await frame.evaluate(() => !!window.late), false, 'the call ran later')
  }
})

// 48
await runScenario('exposeFunction-call-order', async page => {
  const seen = []
  await page.exposeFunction('nodeOdd', i => { seen.push(i) })
  await page.exposeFunction('nodeEven', i => { seen.push(i) })
  for (let i = 0; i < 8; i++) {
    seen.length = 0
    await page.goto(urlA('exposed-frames.html?order'))
    await poll(() => seen.length === 5, 3000, 10)
    eq(seen.join(), '1,2,3,4,5', 'calls')
  }
  // also from different documents, one of them new
  for (let i = 0; i < 8; i++) {
    seen.length = 0
    await page.evaluate(async () => {
      const frame = document.createElement('iframe')
      await new Promise(resolve => { frame.onload = resolve; document.body.append(frame) })
      frame.contentWindow.nodeOdd(1)
      window.nodeEven(2)
      frame.contentWindow.nodeEven(3)
      window.nodeOdd(4)
    })
    await poll(() => seen.length === 4, 3000, 10)
    eq(seen.join(), '1,2,3,4', 'calls of the page and a new frame')
  }
})

// 49
await runScenario('exposeFunction-then-close', async page => {
  const seen = []
  await page.goto(urlA('popup.html'))
  for (let i = 0; i < 3; i++) {
    const opened = adapter.popup(page)
    await page.evaluate(() => { window.opened = window.open('about:blank') })
    const popup = await opened
    await popup.exposeFunction('nodeSeen', v => { seen.push(v) })
    await popup.goto(urlA('exposed-frames.html?child'))
    const closed = new Promise(resolve => popup.once('close', resolve))
    await page.evaluate(() => window.opened.postMessage('close', '*'))
    await Promise.race([closed, sleep(5000)])
    await sleep(200)
  }
  eq(seen.join(), 'close,close,close', 'calls')
  seen.length = 0
  for (let i = 0; i < 6; i++) {
    const opened = adapter.popup(page)
    await page.evaluate(() => { window.open('about:blank') })
    const popup = await opened
    await popup.exposeFunction('nodeSeen', v => { seen.push(v) })
    const closed = new Promise(resolve => popup.once('close', resolve))
    popup.goto(i % 2 ? urlA('exposed-frames.html?close') : `http://localhost:${ports.B}/exposed-frames.html?close`).catch(() => {})
    await Promise.race([closed, sleep(5000)])
    await sleep(200)
  }
  eq(seen.length, 6, 'calls of popups that call when they have loaded, and close')
})

// 50 (names that the command line API has, too, and a page that takes away what a random number needs)
await runScenario('exposeFunction-with-taken-names', async page => {
  const names = ['copy', 'clear', 'keys', 'values', 'table', 'inspect', '$', '$$']
  await page.goto(urlA('own-crypto.html'))
  for (const name of names) await page.exposeFunction(name, () => name)
  for (const p of ['', 'own-crypto.html', 'main.html']) {
    if (p) await page.goto(urlA(p))
    eq(await page.evaluate(async names => (await Promise.all(names.map(name => window[name]?.()))).join(), names), names.join(), `answers, ${p || 'page that was already open'}`)
  }
})

// 51 (what a frame of an open page shows tells whether the page uses its empty document or still waits for the next one)
await runScenario('evaluate-in-frames-of-open-page', async () => {
  const twice = await adapter.openTwice(mod)
  let joined
  try {
    await twice.page.goto(urlA('second.html?open'))
    await twice.page.evaluate(() => {
      for (const used of [true, false]) {
        const frame = Object.assign(document.createElement('iframe'), { src: '/second.html?slow=2000' })
        document.body.append(frame)
        if (used) frame.contentDocument.body.innerHTML = '<p>filled by the page</p>'
      }
    })
    joined = await twice.join()
    const page = (await twice.pages(joined)).find(p => p.url() === urlA('second.html?open'))
    const texts = await Promise.all(page.frames().slice(1).map(f => f.evaluate(() => document.body.innerText)))
    eq(texts.join(), 'filled by the page,Second Page', 'texts')
  } finally {
    if (joined) await twice.leave(joined)
    await twice.close()
  }
})

// 52 (a connection that comes later must not answer, or repeat, the calls of the first one)
await runScenario('exposeFunction-in-two-connections', async () => {
  const twice = await adapter.openTwice(mod)
  let joined
  try {
    const seen = []
    let release, started
    const called = new Promise(resolve => { started = resolve })
    const released = new Promise(resolve => { release = resolve })
    await twice.page.exposeFunction('nodeFirst', async i => { seen.push('first ' + i); started(); await released; return 'from first' })
    await twice.page.goto(urlA('second.html?twice'))
    const answer = twice.page.evaluate(() => window.nodeFirst(1))
    await called
    joined = await twice.join()
    const page = (await twice.pages(joined)).find(p => p.url() === urlA('second.html?twice'))
    await page.exposeFunction('nodeSecond', i => { seen.push('second ' + i) })
    await sleep(300)
    release()
    eq(await answer, 'from first', 'answer of the first connection')
    eq(seen.join(), 'first 1', 'calls')
  } finally {
    if (joined) await twice.leave(joined)
    await twice.close()
  }
})

if (pptr) {
  // 53 (Puppeteer only: `isolate: false` is a hint for speed, not for other results)
  await runScenario('aria-query-without-isolation', async page => {
    await page.setContent('<main><button id="a">Save</button><button id="b" aria-label="Save">OK</button></main>')
    const main = await page.$('main')
    for (const [name, root] of Object.entries({ page, main })) {
      for (const isolate of [true, false]) {
        for (const selector of ['aria/Save', '::-p-aria(Save)']) {
          const found = await root.$$(selector, { isolate })
          eq((await Promise.all(found.map(h => h.evaluate(el => el.id)))).join(), 'a,b', `${name}.$$(${selector}, isolate: ${isolate})`)
        }
      }
    }
  })

  // 54 (what the library sends to the page must not call a function of the same name that is not its own)
  await runScenario('exposeFunction-next-to-other-functions', async page => {
    let dialogs = 0
    page.on('dialog', dialog => { dialogs++; dialog.dismiss().catch(() => {}) })
    await page.exposeFunction('alert', () => {})
    await page.exposeFunction('nodeReport', () => {})
    await page.evaluateOnNewDocument(() => {
      window.ownCalls = 0
      window.nodeReport = () => { window.ownCalls++ }
    })
    await page.exposeFunction('nodeAdd', (a, b) => a + b)
    await page.removeExposedFunction('alert')
    for (const removed of [false, true]) {
      if (removed) await page.removeExposedFunction('nodeReport')
      await page.goto(urlA('main.html'))
      eq(await page.evaluate(() => window.nodeAdd(2, 3)), 5, 'answer of the function that is still exposed')
      eq(await page.evaluate(() => window.ownCalls), 0, "calls of the page's own function")
    }
    eq(dialogs, 0, 'dialogs')
  })
}

// The snapshots that each click left in a trace
async function traceOfClicks(page, act) {
  const file = path.join(os.tmpdir(), `trace-${process.pid}.zip`)
  await page.context().tracing.start({ snapshots: true })
  await act()
  await page.context().tracing.stop({ path: file })
  const events = [...unzip(fs.readFileSync(file))].filter(([n]) => n.endsWith('.trace')).flatMap(([, b]) => b.toString().trim().split('\n')).map(l => JSON.parse(l))
  fs.unlinkSync(file)
  const snapshots = events.filter(e => e.type === 'frame-snapshot').map(e => e.snapshot)
  return events.filter(e => e.type === 'before' && e.method === 'click').map(e => snapshots.filter(s => s.callId === e.callId))
}

// A screenshot waits for fonts: `act` runs after it started and before the image is taken
async function screenshotDuring(page, act) {
  let release
  const released = new Promise(resolve => { release = resolve })
  await page.route('**/hold.woff', async route => { await released; await route.abort().catch(() => {}) })
  const asked = page.waitForRequest('**/hold.woff')
  await page.evaluate(() => { const f = new FontFace('Hold', 'url(/hold.woff)'); document.fonts.add(f); f.load().catch(() => {}) })
  await asked
  const screenshot = page.screenshot()
  await sleep(200)
  await act()
  release()
  const image = await screenshot
  await page.unroute('**/hold.woff')
  return image.toString('base64')
}

if (!pptr) {
  // 53 (Playwright only: a context's init scripts also run in popups, once per document)
  await runScenario('popup-init-script-once', async () => {
    const own = await browser.newContext({ viewport: null })
    try {
      await own.addInitScript(() => { window.initRuns = (window.initRuns || 0) + 1 })
      const page = await own.newPage()
      await page.goto(urlA('popup-count.html'))
      const popup = adapter.popup(page)
      await page.click('#open')
      await popup
      const seen = await poll(() => page.$eval('#open', el => el.dataset.later && el.dataset.now + '|' + el.dataset.later), 6000)
      eq(seen, '1|1', 'runs in the popup, right away | later')
    } finally {
      await own.close().catch(() => {})
    }
  })

  // 54
  await runScenario('clock-on-loaded-page', async page => {
    await lateFrames(page)
    await page.clock.setFixedTime(new Date('2001-02-03T04:05:06'))
    await eqInLateFrames(page, 'year', '2001')
  })

  // 55
  await runScenario('screenshot-style-in-frames', async page => {
    await lateFrames(page)
    await page.screenshot({ style: 'h2 { visibility: hidden }' })
    await eqInLateFrames(page, 'styles', '1')
  })

  // 56 (a caret that blinks makes screenshots of the same page differ, so it is hidden by default)
  await runScenario('screenshot-hides-caret', async page => {
    // Chrome can refuse to capture a window that has just opened
    await poll(() => page.screenshot())
    const images = async options => {
      const seen = new Set()
      for (let i = 0; i < 10; i++) {
        seen.add((await page.screenshot(options)).toString('base64'))
        await sleep(130)
      }
      return seen.size
    }
    const pages = {
      plain: '<style>input { caret-color: red }</style><input>',
      important: '<style>#a { caret-color: red !important }</style><input id="a">',
      shadow: '<div><template shadowrootmode="open"><style>input { caret-color: red }</style><input></template></div>',
    }
    for (const [name, html] of Object.entries(pages)) {
      await page.goto('about:blank')
      await page.evaluate(html => document.body.setHTMLUnsafe(html), html)
      await page.locator('input').focus()
      eq(await images(), 1, `different screenshots by default, ${name}`)
      eq(await images({ caret: 'initial' }), 2, `different screenshots with the caret, ${name}`)
    }
    // also in a field that gets the focus while the screenshot waits
    await page.goto(urlA('main.html'))
    await page.addStyleTag({ content: '#inp { caret-color: red }' })
    const late = await screenshotDuring(page, () => page.focus('#inp'))
    eq(late === (await page.screenshot()).toString('base64'), true, 'same screenshot after a late focus')
  }, { timeout: 30000 })

  // 57 (stopping the coverage must not end what a running screenshot needs to show the caret again)
  await runScenario('screenshot-while-coverage-stops', async page => {
    await page.goto(urlA('main.html'))
    await page.addStyleTag({ content: '#inp { caret-color: rgb(255, 0, 0) }' })
    await poll(() => page.screenshot())
    await page.focus('#inp')
    const caret = () => page.$eval('#inp', el => getComputedStyle(el).caretColor)
    await page.coverage.startCSSCoverage()
    await screenshotDuring(page, () => page.coverage.stopCSSCoverage())
    eq(await caret(), 'rgb(255, 0, 0)', 'color of the caret after the screenshot')
    for (let i = 0; i < 8; i++) {
      await page.coverage.startCSSCoverage()
      await Promise.all([page.screenshot(), sleep(i * 8).then(() => page.coverage.stopCSSCoverage())])
      eq(await caret(), 'rgb(255, 0, 0)', 'color of the caret after a screenshot at the same time')
    }
  })

  // 58 (hiding the caret is no reason to touch anything else on the page)
  await runScenario('screenshot-keeps-transitions', async page => {
    await poll(() => page.screenshot())
    await page.goto(urlA('main.html'))
    await page.addStyleTag({ content: '#title, #inp { transition: opacity 20s }' })
    await page.evaluate(() => document.addEventListener('transitionrun', () => { document.documentElement.dataset.ran = +(document.documentElement.dataset.ran || 0) + 1 }))
    await screenshotDuring(page, () => page.evaluate(() => {
      for (const id of ['title', 'inp']) document.getElementById(id).style.opacity = '0.5'
    }))
    eq(await page.$eval('html', el => el.dataset.ran), '2', 'transitions that ran')
  })

  // 59 (snapshots of a trace must still show which element an action used)
  await runScenario('trace-marks-target', async page => {
    const [click] = await traceOfClicks(page, async () => {
      await page.goto(urlA('main.html'))
      await page.click('#btn')
    })
    check(click.some(s => JSON.stringify(s.html).includes('"__playwright_target__"')), 'no snapshot marks the clicked element')
  })

  // 60 (three snapshots of each of the three documents, also when the click is the first thing that happens there)
  await runScenario('trace-snapshots-in-frames', async page => {
    const clicks = await traceOfClicks(page, async () => {
      await lateFrames(page)
      await page.click('#fid')
      await page.reload()
      await poll(() => page.frames().length === LATE_FRAMES, 6000)
      await sleep(500)
      await page.click('#fid')
    })
    eq(clicks.map(c => new Set(c.map(s => s.phase + s.frameId)).size).join(), [3 * LATE_FRAMES, 3 * LATE_FRAMES].join(), 'snapshots of the first click, of the click after a reload')
  })

  // 61 (a match in a frame nobody has touched yet must be found, and must make a second match ambiguous)
  await runScenario('frameLocator-in-any-frame', async page => {
    const click = () => page.frameLocator().getByRole('button').click({ timeout: 2000 })
    const clicks = () => page.$eval('html', el => el.dataset.clicks)
    await page.goto(urlA('any-frame.html'))
    await click()
    await sleep(200)
    eq(await clicks(), '1', 'clicks with one match')
    await page.goto(urlA('any-frame.html?both'))
    const error = await click().then(() => 'none', e => e.message)
    check(/multiple frames/.test(error), 'error with two matches: ' + error)
    await sleep(200)
    eq(await clicks(), '0', 'clicks with two matches')
  })

  // 62 (the argument belongs to the caller, also when it has names that Playwright uses itself)
  await runScenario('init-script-arguments', async page => {
    const text = "__pwClock (globalThis['__playwright__binding__controller__'].parseInitScriptArg("
    await page.addInitScript(text => { window.initPlain = text }, text)
    await page.addInitScript(({ text, add }) => { window.initText = text; window.initAdd = add }, { text, add: (a, b) => a + b }, { exposeFunctions: true })
    await page.goto(urlA('main.html'))
    eq(await page.evaluate(() => window.initPlain), text, 'text argument')
    eq(await page.evaluate(() => window.initText), text, 'text argument next to a function')
    eq(await page.evaluate(() => window.initAdd(2, 3)), 5, 'result of the function argument')
    // the name of a function that the context exposes, also one that looks like a name Playwright makes up
    for (const name of ['nodeName', '__pw_fn_name']) {
      await page.context().exposeFunction(name, () => {})
      const call = `(globalThis['${name}'].parseInitScriptArg(`
      await page.addInitScript(call => { window.initPlain = call }, call)
      await page.addInitScript(({ call }) => { window.initCall = call }, { call, add: () => {} }, { exposeFunctions: true })
      await page.goto(urlA('main.html'))
      eq(await page.evaluate(() => window.initPlain), call, 'text argument with the name of an exposed function')
      eq(await page.evaluate(() => window.initCall), call, 'text argument with the name of an exposed function, next to a function')
    }
  })

  // 63 (what waits inside the library must not depend on the page's clock)
  await runScenario('exposeFunction-with-paused-clock', async () => {
    // the clock belongs to the context, and the next scenarios need theirs
    const own = await browser.newContext({ viewport: null })
    try {
      const page = await own.newPage()
      await page.clock.install({ time: new Date('2001-02-03T04:05:06') })
      await page.clock.pauseAt(new Date('2001-02-03T04:05:16'))
      await page.exposeFunction('nodeSeen', () => 'answered')
      for (const go of [() => page.goto(urlA('exposed-frames.html?top')), () => page.reload()]) {
        await go()
        await sleep(1000)
        const outs = await Promise.all(page.frames().map(f => f.$eval('#out', el => el.textContent)))
        eq(outs.join(), 'answered,answered,answered,answered', 'documents')
      }
    } finally {
      await own.close().catch(() => {})
    }
  })

  // 64 (the frame that a callback gets is the one that made the call, also when it is gone by then)
  await runScenario('exposeBinding-names-its-frame', async page => {
    const seen = []
    await page.exposeBinding('nodeFrom', ({ frame }, i) => { seen.push(i + ' ' + frame.name()) })
    for (const src of ['/frame.html', 'about:blank']) {
      for (const wait of [100, 0]) {
        for (const how of ['stay', 'remove', 'remove all']) {
          seen.length = 0
          await page.goto(urlA('second.html'))
          await page.evaluate(async ([src, wait, how]) => {
            const list = [0, 1, 2].map(i => Object.assign(document.createElement('iframe'), { src, name: 'frame' + i }))
            await Promise.all(list.map(frame => new Promise(resolve => { frame.onload = resolve; document.body.append(frame) })))
            if (wait) await new Promise(resolve => setTimeout(resolve, wait))
            for (const i of [2, 0]) list[i].contentWindow.nodeFrom(i)
            if (how === 'remove') list[2].remove()
            if (how === 'remove all') for (const frame of list) frame.remove()
          }, [src, wait, how])
          await poll(() => seen.length === 2, 3000)
          eq(seen.join(), '2 frame2,0 frame0', `calls, ${how}, ${src}, after ${wait} ms`)
        }
      }
    }
  })

  // 65
  await runScenario('screenshot-with-focus-in-cross-site-frame', async page => {
    await poll(() => page.screenshot())
    const connection = browser._connection.toImpl(page).delegate._mainFrameSession._client._connection
    await page.goto(urlA('iframes.html'))
    const frame = page.frames().find(f => f.url().startsWith('http://localhost:'))
    await frame.evaluate(() => {
      document.body.insertAdjacentHTML('beforeend', '<style>input { caret-color: rgb(255, 0, 0) }</style><input>')
    })
    const input = frame.locator('input')
    await input.focus()
    const caret = () => input.evaluate(el => getComputedStyle(el).caretColor)
    let sessions
    for (let i = 0; i < 8; i++) {
      await page.screenshot()
      eq(await caret(), 'rgb(255, 0, 0)', 'color of the caret after a screenshot')
      sessions ??= connection._sessions.size
    }
    eq(connection._sessions.size, sessions, 'CDP sessions after 8 screenshots, as after the first one')
  })
}

// ---- shutdown: clean close with a deadline, then reap anything left over ----
await Promise.race([Promise.resolve().then(() => browser.close()).catch(() => {}), sleep(10000)])
finish(0)
