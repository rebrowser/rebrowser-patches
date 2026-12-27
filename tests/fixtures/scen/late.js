// Records in <html data-*> what this document sees without the library ever touching it: the answer of an exposed
// function once there is one, whether another one is there now, the year (page.clock), and how many <style> elements appeared (screenshot style).
(() => {
  const root = document.documentElement
  root.dataset.styles = 0
  new MutationObserver(list => {
    for (const m of list) for (const n of m.addedNodes) if (n.nodeName === 'STYLE') root.dataset.styles++
  }).observe(document, { childList: true, subtree: true })
  let asked = false
  setInterval(() => {
    root.dataset.year = new Date().getFullYear()
    root.dataset.exposed = typeof window.nodeUnused
    if (asked || typeof window.nodeAdd !== 'function') return
    asked = true
    root.dataset.calls = 1
    window.nodeAdd(2, 3).then(v => { root.dataset.sum = v }, e => { root.dataset.sum = 'error ' + e.message })
  }, 50)
})()
