// For about a second after a deploy the page can name a file that the server answers with 404. Nothing of the
// app runs then, so this is a script of its own: it loads the page again, at most three times a minute.
const KEY = 'start-again'
const again = () => {
  if (!navigator.onLine) return
  const tries = (sessionStorage.getItem(KEY) ?? '').split(' ').filter((at) => Date.now() - at < 60_000)
  if (tries.length > 2) return
  sessionStorage.setItem(KEY, [...tries, Date.now()].join(' '))
  setTimeout(() => location.reload(), 1000 * (tries.length + 1))
}
// Deferred, it runs once the style sheet is in or has failed, and before the module, whose error comes when its
// turn does. Chromium gives a sheet that failed the same as an empty one, so a value of tokens.css is looked for.
if (!getComputedStyle(document.documentElement).getPropertyValue('--bar-h')) again()
addEventListener('error', (e) => e.target.type === 'module' && again(), true)
// Whoever has been here knows what the site is: the tab has only its name, and who is connected (src/shell/attention.ts).
try {
  if (localStorage.getItem('wt-known')) document.title = 'urletc'
} catch {
  // Storage is off: the title stays as it is.
}
