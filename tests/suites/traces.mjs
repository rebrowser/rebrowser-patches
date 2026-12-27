// Suite "traces": a page with a strict detector as its first script, and one kind of library work per page. What the
// detector noticed must be the same as with nobody there (plain Chrome, no CDP):
//
//   idle:       globals before the first script; with Runtime.enable, Chrome looks into every error that a page logs
//   evaluate:   Playwright's UtilityScript looks up window.__pwClock, a page can plant a getter for it
//   read:       reading text through a locator dispatches __playwright_mark_target__ events; reads go through the page's
//               own getters and give the page user activation, as if somebody had clicked
//   handles:    the same; previews of element handles ran the page's own textContent getter
//   wait:       waitForFunction() and Puppeteer's locators left four __ariaQuerySelector* functions on window
//   act:        clicks and fills dispatch the same events; replacing the root element another one
//   expose:     an exposed function shows the library's name in its helpers and the library's code in its source; its
//               answer gives the page user activation
//   remove:     the same without the source, as the function is gone when the page looks
//   files:      addScriptTag/addStyleTag/addInitScript({ path }) named the local file in a sourceURL comment
//   screenshot: Playwright writes caret-color into the style attribute of every input to hide the caret, which also
//               starts the page's transitions
//
//   controls: the unpatched library must show every tell listed in UPSTREAM, else the detector is broken
//   gates (must be clean): the patched library in both modes
import path from 'node:path'
import { newSuite, table } from '../lib/report.mjs'
import { run as runCmd, lastJsonLine, tail } from '../lib/util.mjs'
import { runPlain } from '../lib/browserRuns.mjs'

const NAMED = /playwright|puppeteer|rebrowser|__pw|__aria/i
// our own test functions, which a page is expected to see
const TEST_GLOBALS = ['userFunction', '__injectedStack']

const UPSTREAM = {
  pptr: { idle: 'previews', read: 'reads activation', handles: 'activation', wait: 'globals', expose: 'globals source previews activation', remove: 'globals activation', files: 'file' },
  pw: { idle: 'previews', evaluate: 'lookups', read: 'events reads activation', handles: 'reads activation', wait: 'lookups', act: 'events', expose: 'globals source previews activation', remove: 'globals activation', files: 'file', screenshot: 'styles activation', initFile: 'file' },
}
// These steps run code of the caller or change a field, and that counts as activity of the user on purpose
const ACTIVE_STEPS = ['evaluate', 'wait', 'act', 'files']

/** What gives the library away in this report, by kind. */
function tells(step, r, plain) {
  const out = {}
  const names = r.names.filter(k => !plain.names.includes(k) && !TEST_GLOBALS.includes(k))
  const added = r.added.filter(k => !TEST_GLOBALS.includes(k) && (!['expose', 'remove'].includes(step) || NAMED.test(k)))
  if (names.length || added.length) out.globals = [...names, ...added].join(' ')
  if (r.lookups.length) out.lookups = r.lookups.join(' ')
  if (r.events.length) out.events = r.events.join(' ')
  if (r.previews) out.previews = `${r.previews} logged errors read`
  if (r.reads) out.reads = `${r.reads} calls of the page's getters`
  if (r.styles.length) out.styles = String(r.styles[0])
  if (r.file) out.file = 'injected file is named'
  const named = r.texts.find(text => NAMED.test(text) && !TEST_GLOBALS.includes(text))
  if (step === 'expose' && !r.sources.every(s => /\{\s*\[native code\]\s*\}$/.test(s))) out.source = 'source of the exposed function'
  else if (named && ['expose', 'remove'].includes(step)) out.source = 'name of the library: ' + named
  if (r.active && !ACTIVE_STEPS.includes(step)) out.activation = 'user activation without input'
  return out
}

export async function run(ctx) {
  const s = newSuite('traces')
  const plainRun = await runPlain(ctx, 'traces plain', 'traces.html', 'wait=1500')
  s.gate('plain-chrome-reports', plainRun.ok, plainRun.ok ? 'plain Chrome reported' : plainRun.error, { broken: true })
  if (!plainRun.ok) return s.finish()
  // Chrome for Testing and Chromium try out features by default, and Playwright's launch switch turns that off, so some
  // globals differ. Google Chrome has the same ones either way.
  const untried = await runPlain(ctx, 'traces plain, no trials', 'traces.html', 'wait=1500', ['--disable-field-trial-config'])
  s.gate('plain-chrome-without-trials-reports', untried.ok, untried.ok ? 'plain Chrome without field trials reported' : untried.error, { broken: true })
  if (!untried.ok) return s.finish()
  const plain = { names: [...plainRun.report.names, ...untried.report.names] }
  const rows = []
  for (const fam of [ctx.project.pptr, ctx.project.pw]) {
    if (!fam) continue
    const cfgs = [
      { id: `${fam.key}-unpatched-${fam.upstream.name}@${fam.upstream.version}`, lib: fam.upstream.alias, control: true },
      { id: `${fam.key}-patched-default`, lib: fam.patched.name },
      { id: `${fam.key}-patched-alwaysIsolated`, lib: fam.patched.name, mode: 'alwaysIsolated' },
    ]
    for (const c of cfgs) {
      const r = await runCmd('node', [path.join(ctx.project.workers, 'traces.mjs'), c.lib, fam.key, ctx.chrome.path, ctx.server.url('traces.html'), c.id], {
        cwd: ctx.project.dir, display: true, tmp: ctx.tmp, env: { REBROWSER_PATCHES_RUNTIME_FIX_MODE: c.mode }, timeoutMs: 180000,
      })
      const steps = lastJsonLine(r.stdout)?.steps || {}
      if (!Object.keys(steps).length) s.gate(`${c.id}-ran`, false, `run failed: ${tail(r.stderr || r.stdout, 300)}`, { broken: c.control })
      for (const [step, status] of Object.entries(steps)) {
        const report = await ctx.server.waitForReport(`${c.id} ${step}`, 5000)
        const found = report ? tells(step, report, plain) : {}
        const shown = status !== 'ok' ? `step failed: ${status}` : !report ? 'no report from the page' : Object.entries(found).map(([k, v]) => `${k}: ${v.slice(0, 120)}`).join('; ') || 'nothing'
        const missed = c.control ? (UPSTREAM[fam.key][step] || '').split(' ').filter(k => k && !found[k]) : []
        const pass = status === 'ok' && !!report && (c.control ? !missed.length : !Object.keys(found).length)
        ctx.log(`[traces] ${c.id} ${step}: ${shown}`)
        s.rows.push({ config: c.id, family: fam.key, lib: c.lib, mode: c.mode || 'default', step, control: !!c.control, found, status, pass })
        s.gate(`${c.id}-${step}`, pass, c.control ? `control: the page noticed ${shown}${missed.length ? `, expected also ${missed.join(', ')}` : ''}` : `patched: the page noticed ${shown}, expected nothing`, { broken: !!c.control })
        rows.push([c.id, step, c.control ? (UPSTREAM[fam.key][step] || '-') : 'nothing', shown.slice(0, 110), pass ? 'PASS' : 'FAIL'])
      }
    }
  }
  for (const l of table(['config', 'step', 'expected', 'the page noticed', 'result'], rows)) s.line(l)
  return s.finish()
}
