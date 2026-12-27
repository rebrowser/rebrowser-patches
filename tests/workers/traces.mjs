// Opens traces.html once per step, does one kind of work with the library there and leaves the page, which then reports
// what it noticed to the fixture server.
// usage: node traces.mjs <importName> <pptr|pw> <chromePath> <url of traces.html> <tag prefix>
// Prints one JSON line { steps: { <step>: "ok" | <error> } }. Exit 1 on failure.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const [lib, family, executablePath, url, prefix] = process.argv.slice(2)
const pptr = family === 'pptr'
const sleep = ms => new Promise(r => setTimeout(r, ms))
const args = ['--no-sandbox', '--disable-dev-shm-usage']

// Internal names in the library's own files: __x, playwrightX, _pwX ...
function internalNames() {
  const root = path.dirname(createRequire(import.meta.url).resolve(lib + '/package.json'))
  const names = new Set()
  for (const f of fs.readdirSync(path.join(root, 'lib'), { recursive: true })) {
    if (!/\.js$/.test(f)) continue
    const text = fs.readFileSync(path.join(root, 'lib', f), 'utf8')
    for (const m of text.matchAll(/\b(__[A-Za-z]\w{2,}|(?:playwright|puppeteer|pw)[A-Z_]\w{2,}|_(?:playwright|puppeteer|pw)\w{2,})\b/g)) names.add(m[1])
  }
  for (const n of ['__proto__', '__defineGetter__', '__defineSetter__', '__lookupGetter__', '__lookupSetter__']) names.delete(n)
  return [...names]
}

const files = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tr.')), 'traces-injected')
fs.writeFileSync(files + '.js', 'window.__injectedStack = new Error().stack')
fs.writeFileSync(files + '.css', 'h1 { color: rgb(1, 2, 3) }')
fs.writeFileSync(files + '-init.js', 'window.__injectedStack = new Error().stack')

const steps = {
  idle: async () => {},
  evaluate: async page => { await page.evaluate(() => 1) },
  read: async page => {
    await page.title()
    await page.content()
    if (pptr) await page.waitForSelector('#title')
    else {
      await page.locator('#title').textContent()
      await page.locator('h1').allTextContents()
      await page.getByRole('button').count()
    }
  },
  handles: async page => {
    for (const h of await page.$$('h1, button')) await h.boundingBox()
    if (pptr) await page.$$('button', { isolate: false })
  },
  wait: async page => {
    await page.waitForFunction(() => true)
    if (pptr) await page.locator('#btn').wait()
  },
  act: async page => {
    await page.click('#btn')
    if (pptr) await page.locator('#inp').fill('text')
    else await page.fill('#inp', 'text')
    // a page may replace its root element, e.g. with document.write()
    await page.evaluate(() => { document.replaceChild(document.documentElement.cloneNode(true), document.documentElement) })
  },
  expose: async page => { await page.exposeFunction('userFunction', () => 1) },
  remove: async page => {
    const exposed = await page.exposeFunction('userFunction', () => 1)
    if (pptr) await page.removeExposedFunction('userFunction')
    else await exposed.dispose()
  },
  files: async page => {
    await page.addStyleTag({ path: files + '.css' })
    await page.addScriptTag({ path: files + '.js' })
  },
  screenshot: async page => { await page.screenshot() },
}
if (!pptr) steps.initFile = async () => {}
const beforeOpening = { initFile: page => page.addInitScript({ path: files + '-init.js' }) }

let browser
const out = { steps: {} }
try {
  const mod = await import(lib)
  let newPage
  if (pptr) {
    const api = mod.default?.launch ? mod.default : mod
    browser = await api.launch({ executablePath, headless: false, defaultViewport: null, args })
    newPage = () => browser.newPage()
  } else {
    browser = await (mod.chromium || mod.default?.chromium).launch({ executablePath, headless: false, args })
    newPage = async () => (await browser.newContext({ viewport: null })).newPage()
  }
  const names = encodeURIComponent(internalNames().join())
  for (const [step, work] of Object.entries(steps)) {
    const page = await newPage()
    await beforeOpening[step]?.(page)
    await page.goto(`${url}?tag=${encodeURIComponent(`${prefix} ${step}`)}#${names}`, { waitUntil: 'load', timeout: 30000 })
    try {
      await Promise.race([work(page), sleep(10000).then(() => { throw new Error('timed out') })])
      out.steps[step] = 'ok'
    } catch (e) {
      out.steps[step] = String((e && e.message) || e).split('\n')[0]
    }
    await sleep(200)
    await page.goto('about:blank')
    await page.close()
  }
} catch (e) {
  out.error = String((e && e.message) || e).slice(0, 400)
  console.error('FAILED', lib, out.error)
}
fs.rmSync(path.dirname(files), { recursive: true, force: true })
try { await Promise.race([browser?.close(), sleep(10000)]) } catch {}
console.log(JSON.stringify(out))
process.exit(out.error ? 1 : 0)
