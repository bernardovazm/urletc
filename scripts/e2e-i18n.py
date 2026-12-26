"""E2E: interface language (src/core/i18n.ts).

A browser in Portuguese (pt-BR) and one in Spanish (es-ES) get the page in their language, with
<html lang> set to match, and no text the catalogs translate is left in English on the main page,
the Tools launcher, Connect, Settings, Shells and Download App: every visible text node and every
title, aria-label and placeholder is compared with the English keys of src/locales/<lang>/*.json.
In Settings the Language choice overrides the browser's language, survives a reload, and
Automatic goes back to it. A browser in another language (de-DE) gets English, and so does one
whose catalog fails to load; <html lang> is set before the catalog arrives.
"""
import glob
import json
import os
import re
import sys
from playwright.sync_api import sync_playwright

BASE = os.environ.get('E2E_BASE', 'http://localhost:5199')
REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
CTX = '\u0004'
passed, failed = [], []


def check(name, cond, extra=''):
    (passed if cond else failed).append(name)
    print(('PASS ' if cond else 'FAIL ') + name + ('' if cond else f' {extra}'))


def catalog(lang):
    merged = {}
    for f in sorted(glob.glob(os.path.join(REPO, 'src', 'locales', lang, '*.json'))):
        with open(f, encoding='utf-8') as fh:
            merged.update(json.load(fh))
    return merged


def untranslated(cat):
    """English texts the catalog words differently, without variables (those are filled in at
    run time, so the shown text is not the key). A text that is also some key's translation
    (pt "Status" for "State", say) is left out: seeing it proves nothing."""
    values = set()
    for v in cat.values():
        values.update([v] if isinstance(v, str) else v.values())
    out = {}
    for key, v in cat.items():
        text = key.split(CTX)[-1]
        shown = v if isinstance(v, str) else v.get('other', '')
        if '{' in text or len(text) < 3 or shown == text or text in values:
            continue
        out[text] = shown
    return out


TEXTS_JS = """() => {
  const out = []
  const shown = (e) => {
    // Commands and code (code, pre, kbd, samp) are typed as shown, never translated.
    if (!e || e.closest('script, style, template, [hidden], code, pre, kbd, samp')) return false
    const r = e.getBoundingClientRect()
    return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'
  }
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  while (walk.nextNode()) {
    const n = walk.currentNode
    const t = n.nodeValue.trim()
    if (t && shown(n.parentElement)) out.push(t)
  }
  for (const e of document.querySelectorAll('[title], [aria-label], [placeholder]'))
    if (shown(e)) for (const a of ['title', 'aria-label', 'placeholder']) {
      const v = e.getAttribute(a)
      if (v && v.trim()) out.push(v.trim())
    }
  return out
}"""


def english_left(pg, english):
    return sorted({t for t in pg.evaluate(TEXTS_JS) if t in english})


def open_tool(pg, tool):
    pg.locator('.topbar button.tools-btn').first.click()
    pg.locator(f'.menu.tool-grid button.tool-open[data-tool="{tool}"]').first.click()
    pg.locator(f'details.card[data-tool="{tool}"]').last.wait_for(timeout=15000)
    pg.keyboard.press('Escape')
    pg.wait_for_timeout(300)


def boot(pg):
    pg.goto(f'{BASE}/')
    pg.wait_for_selector('.composer', timeout=30000)
    pg.wait_for_timeout(800)


def survey(pg, lang, label):
    """Every view the survey covers, each checked for English the catalog translates."""
    english = untranslated(catalog(lang))
    check(f'{label}: the catalog has texts to compare with', len(english) > 500, str(len(english)))
    boot(pg)
    check(f'{label}: <html lang> names the language', pg.evaluate('document.documentElement.lang') == {'pt': 'pt-BR', 'es': 'es'}[lang],
          pg.evaluate('document.documentElement.lang'))
    left = english_left(pg, english)
    check(f'{label}: the main page shows no English the catalog translates', not left, str(left[:20]))

    pg.locator('.topbar button.tools-btn').first.hover()
    pg.wait_for_selector('.menu.tool-grid', timeout=5000)
    left = english_left(pg, english)
    pg.locator('.menu.tool-grid .tool-more').click()
    left += english_left(pg, english)
    check(f'{label}: the Tools launcher shows no English the catalog translates', not left, str(left[:20]))
    pg.keyboard.press('Escape')
    pg.mouse.click(5, 400)
    pg.wait_for_timeout(300)

    pg.locator('.topbar button.tool-pin[data-tool="connect"]').first.click()
    pg.wait_for_selector('.modal', timeout=5000)
    left = english_left(pg, english)
    check(f'{label}: Connect shows no English the catalog translates', not left, str(left[:20]))
    pg.keyboard.press('Escape')
    pg.wait_for_timeout(300)

    for tool in ('settings', 'shells', 'download'):
        open_tool(pg, tool)
        left = english_left(pg, english)
        check(f'{label}: the {tool} card shows no English the catalog translates', not left, str(left[:20]))

    pg.evaluate("location.hash = '#/t/ask-ai'")
    pg.wait_for_selector('.ai-bar', timeout=10000)
    left = english_left(pg, english)
    check(f'{label}: the AI chat shows no English the catalog translates', not left, str(left[:20]))
    pg.locator('.ai-provider').click()
    pg.wait_for_selector('.ai-settings', timeout=10000)
    for part in pg.locator('.ai-settings details > summary').all():
        part.click()
    left = english_left(pg, english)
    check(f'{label}: its settings show no English the catalog translates', not left, str(left[:20]))
    pg.locator('.ai-site[data-site=Gemini]').click()
    pg.keyboard.press('Escape')
    pg.locator('.ai-toggle').click()

    # Playwright's headless shell (Chromium 159) crashes the renderer on
    # SpeechRecognition.available({processLocally: true}); Chrome and full Chromium answer it.
    pg.add_init_script("""for (const SR of [window.SpeechRecognition, window.webkitSpeechRecognition])
        if (SR) SR.available = async ({ processLocally }) => (processLocally ? 'unavailable' : 'available')""")
    pg.goto(f'{BASE}/#/dictate')
    pg.wait_for_selector('.dict-text', timeout=20000)
    pg.locator('details.dict-help > summary').click()
    left = english_left(pg, english)
    check(f'{label}: the dictation page shows no English the catalog translates', not left, str(left[:20]))


with sync_playwright() as p:
    browser = p.chromium.launch()

    for lang, loc in (('pt', 'pt-BR'), ('es', 'es-ES')):
        ctx = browser.new_context(locale=loc, viewport={'width': 1400, 'height': 1000})
        pg = ctx.new_page()
        survey(pg, lang, loc)
        ctx.close()

    # The choice in Settings: English over a Portuguese browser, kept on reload, then Automatic.
    ctx = browser.new_context(locale='pt-BR', viewport={'width': 1400, 'height': 1000})
    pg = ctx.new_page()
    boot(pg)
    open_tool(pg, 'settings')
    sel = pg.locator('details.card[data-tool="settings"] select.lang-select').last
    opts = sel.locator('option').all_inner_texts()
    check('settings: Language offers Automatic (the browser\'s language) and each language by its own name',
          bool(opts) and opts[0].startswith('Autom') and 'Português (Brasil)' in opts[0] and 'English' in opts and 'Español' in opts, str(opts))
    with pg.expect_navigation():
        sel.select_option('en')
    pg.wait_for_selector('.composer', timeout=30000)
    check('settings: choosing English reloads the page in English',
          pg.evaluate('document.documentElement.lang') == 'en' and pg.locator('.topbar button.tools-btn').first.inner_text().strip() == 'Tools',
          pg.locator('.topbar button.tools-btn').first.inner_text())
    pg.reload()
    pg.wait_for_selector('.composer', timeout=30000)
    check('settings: the choice survives a reload', pg.evaluate("localStorage.getItem('urletc-lang')") == 'en' and pg.evaluate('document.documentElement.lang') == 'en')
    open_tool(pg, 'settings')
    links = pg.locator('.settings-about a').all_inner_texts()
    check('settings: the links to support urletc are there in every language', links == ['Source code', 'Sponsor', 'Buy Me a Coffee'], str(links))
    sel = pg.locator('details.card[data-tool="settings"] select.lang-select').last
    with pg.expect_navigation():
        sel.select_option('auto')
    pg.wait_for_selector('.composer', timeout=30000)
    check('settings: Automatic goes back to the browser\'s language', pg.evaluate('document.documentElement.lang') == 'pt-BR')
    ctx.close()

    # The catalog held back, then refused: a browser deciding whether to offer a translation reads
    # <html lang> before the texts are in.
    ctx = browser.new_context(locale='pt-BR', service_workers='block')
    pg = ctx.new_page()
    held = []
    pg.route(re.compile(r'/assets/pt-[^/]+\.js$'), lambda r: held.append(r))
    pg.goto(f'{BASE}/', wait_until='commit')
    for _ in range(100):
        if held:
            break
        pg.wait_for_timeout(100)
    check('the page names its language before its texts arrive', bool(held) and pg.evaluate('document.documentElement.lang') == 'pt-BR',
          f"{len(held)} held, {pg.evaluate('document.documentElement.lang')}")
    for r in held:
        r.abort()
    pg.wait_for_selector('.composer', timeout=30000)
    check('a catalog that fails to load leaves the page in English, and says so',
          pg.evaluate('document.documentElement.lang') == 'en' and pg.locator('.topbar button.tools-btn').first.inner_text().strip() == 'Tools')
    ctx.close()

    ctx = browser.new_context(locale='de-DE')
    pg = ctx.new_page()
    boot(pg)
    check('a browser in a language without a catalog gets English',
          pg.evaluate('document.documentElement.lang') == 'en' and pg.locator('.topbar button.tools-btn').first.inner_text().strip() == 'Tools')
    ctx.close()
    browser.close()

print(f'=== i18n: {len(passed)} passed, {len(failed)} failed ===')
sys.exit(1 if failed else 0)
