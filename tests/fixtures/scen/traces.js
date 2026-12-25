// Plays an anti-bot script that watches for what an automation library leaves in the page. It is the first script of
// the document. location.hash lists the internal names found in the library's own files. Reported when the page is left
// (or after ?wait=<ms>), so nobody has to read the result through the library:
//   names:      own property names of window before any other script ran
//   added:      ... and the ones that appeared later
//   lookups:    internal names somebody read or wrote on any object (a getter waits on Object.prototype)
//   events:     internal names somebody dispatched as an event
//   previews:   the browser looked into an error that was only logged, as it does for a client with Runtime.enable
//   sources:    source code of functions that appeared on window, and of what can be reached from them
//   texts:      ... and the names and strings there
//   reads:      how often the page's own textContent and outerHTML getters ran
//   styles:     style attributes somebody wrote on inputs, and transitions of the color of the caret
//   file:       a script, style or stack names the injected file
//   active:     the page has user activation although nobody clicked or typed
// It also calls window.userFunction as soon as there is one.
(() => {
  const params = new URLSearchParams(location.search)
  const names = Object.getOwnPropertyNames(window)
  const report = { tag: params.get('tag'), names: names.sort(), lookups: [], events: [], previews: 0, reads: 0, styles: [], input: 0 }
  const note = (list, value) => { if (!list.includes(value)) list.push(value) }

  for (const name of decodeURIComponent(location.hash.slice(1)).split(',').filter(Boolean)) {
    addEventListener(name, () => note(report.events, name), true)
    if (name in window) continue
    Object.defineProperty(Object.prototype, name, {
      configurable: true,
      get() { note(report.lookups, name) },
      set(value) { note(report.lookups, name); Object.defineProperty(this, name, { value, writable: true, enumerable: true, configurable: true }) },
    })
  }
  for (const type of ['pointerdown', 'mousedown', 'keydown']) addEventListener(type, e => { if (e.isTrusted) report.input++ }, true)
  for (const [proto, name] of [[Node.prototype, 'textContent'], [Element.prototype, 'outerHTML']]) {
    const own = Object.getOwnPropertyDescriptor(proto, name)
    Object.defineProperty(proto, name, { ...own, get() { if (!sending) report.reads++; return own.get.call(this) } })
  }
  new MutationObserver(list => {
    for (const m of list) if (/^(INPUT|TEXTAREA)$/.test(m.target.nodeName)) note(report.styles, m.target.getAttribute('style'))
  }).observe(document, { attributes: true, subtree: true, attributeFilter: ['style'] })
  addEventListener('transitionrun', e => { if (e.propertyName === 'caret-color') note(report.styles, 'transition of caret-color') }, true)
  addEventListener('error', e => { report.error = String(e.error?.stack || e.message) })
  setInterval(() => {
    const { prepareStackTrace } = Error
    Error.prepareStackTrace = () => { report.previews++ }
    console.debug(new Error('probe'))
    Error.prepareStackTrace = prepareStackTrace
  }, 20)
  const waiting = setInterval(() => {
    if (!window.userFunction) return
    clearInterval(waiting)
    window.userFunction()
  }, 10)

  let sending = false
  const send = () => {
    sending = true
    const before = new Set(names)
    report.added = Object.getOwnPropertyNames(window).filter(k => !before.has(k))
    report.sources = []
    report.texts = []
    const seen = new Set([window, document])
    const look = value => {
      if (typeof value === 'string') note(report.texts, value.slice(0, 200))
      if (Object(value) !== value || seen.has(value) || seen.size > 500) return
      seen.add(value)
      if (typeof value === 'function') report.sources.push(Function.prototype.toString.call(value).slice(0, 2000))
      for (const key of Reflect.ownKeys(value)) {
        note(report.texts, String(key))
        const { value: next, get, set } = Object.getOwnPropertyDescriptor(value, key)
        for (const part of [next, get, set]) look(part)
      }
      if (value instanceof Map) for (const entry of value) entry.forEach(look)
    }
    for (const k of report.added) look(window[k])
    report.file = /traces-injected/.test(document.documentElement.outerHTML + report.error + window.__injectedStack)
    report.active = navigator.userActivation.hasBeenActive && !report.input
    navigator.sendBeacon('/report', JSON.stringify(report))
  }
  if (params.has('wait')) setTimeout(send, Number(params.get('wait')))
  else addEventListener('pagehide', send)
})()
