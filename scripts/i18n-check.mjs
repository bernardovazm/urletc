#!/usr/bin/env node
// Keeps the interface translations complete (src/core/i18n.ts, ARCHITECTURE 2.1). Reads every
// src/**/*.ts with the TypeScript parser and fails when:
//   - a t(), tc() or tp() key is not a literal (a computed key cannot be checked or extracted),
//     or such a call runs at module top level (before initI18n has loaded the catalog);
//   - a key is missing from a language's catalog (src/locales/<lang>/*.json), a plural entry is
//     not {one, other}, or a translation's {variables} differ from the English text's;
//   - two catalog files of one language translate one key differently, or a catalog holds a key
//     no source uses;
//   - interface text is written as a bare literal where people read it: text, title,
//     placeholder, aria-label, alt and label properties, textContent/title/placeholder
//     assignments, setAttribute of those, the children of el(), and the first argument of
//     button(), toast(), sys(), confirm(), alert() and prompt(). A line (or the line above it)
//     holding `i18n-ignore` is exempt: product names, code, data.
//
//   node scripts/i18n-check.mjs                    check everything
//   node scripts/i18n-check.mjs --only src/tools/  report only findings in files under a prefix
//   node scripts/i18n-check.mjs --skeleton pt src/tools/ocr.ts
//                                                  print the keys those files use that the pt
//                                                  catalog lacks, as JSON to fill in

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import ts from 'typescript'

const ROOT = new URL('..', import.meta.url).pathname
const SRC = join(ROOT, 'src')
const LANGS = ['pt', 'es']
const I18N_MODULE = join(SRC, 'core', 'i18n')
const UI_PROPS = new Set(['text', 'title', 'placeholder', 'aria-label', 'ariaLabel', 'alt', 'label', 'aria-description'])
const UI_ASSIGN = new Set(['textContent', 'title', 'placeholder', 'ariaLabel', 'innerText', 'label', 'alt'])
const UI_ATTRS = new Set(['title', 'placeholder', 'aria-label', 'alt', 'aria-description'])
const UI_CALLS = new Set(['button', 'toast', 'sys', 'confirm', 'alert', 'prompt'])
// Single words that read the same in every language this app speaks.
const SAME = new Set([
  'urletc',
  'URLETC',
  'OK',
  'JSON',
  'HTML',
  'CSS',
  'URL',
  'UUID',
  'SHA-256',
  'Base64',
  'OCR',
  'CPF',
  'CNPJ',
  'CEP',
  'PIN',
  'IBAN',
  'TURN',
  'STUN',
  'WebRTC',
  'Nostr',
  'GitHub',
  'PowerShell',
  'Linux',
  'Windows',
  'macOS',
  'Node.js',
])

const args = process.argv.slice(2)
const only = args.includes('--only') ? args[args.indexOf('--only') + 1] : null
const skeletonAt = args.indexOf('--skeleton')
const skeleton = skeletonAt >= 0 ? { lang: args[skeletonAt + 1], files: args.slice(skeletonAt + 2) } : null

function walk(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) {
      if (name !== 'locales') out.push(...walk(p))
    } else if (name.endsWith('.ts') && !name.endsWith('.d.ts')) out.push(p)
  }
  return out
}

const placeholders = (s) => new Set([...String(s).matchAll(/\{(\w+)\}/g)].map((m) => m[1]))
const sameSet = (a, b) => a.size === b.size && [...a].every((x) => b.has(x))
const literalText = (n) => (n && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) ? n.text : null)

// The literal parts of a string or template literal, for the bare-text check.
function literalParts(n) {
  if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return n.text
  if (ts.isTemplateExpression(n)) return [n.head.text, ...n.templateSpans.map((s) => s.literal.text)].join(' ')
  return null
}
function readsAsText(s) {
  const words = s.match(/[A-Za-zÀ-ÿ][A-Za-zÀ-ÿ'-]*/g)
  if (!words) return false
  if (words.length === 1 && (SAME.has(words[0]) || /^[a-z]/.test(words[0]) || /^[A-Z0-9]+$/.test(words[0]))) return false
  return /[A-Za-z]{2,}/.test(s)
}

const errors = []
const keys = new Map() // key -> {plural, vars, where}
const findings = (file) => !only || relative(ROOT, file).startsWith(only.replace(/^\.\//, ''))

for (const file of walk(SRC)) {
  const text = readFileSync(file, 'utf8')
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const lines = text.split('\n')
  const ignored = (node) => {
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line
    return /i18n-ignore/.test(lines[line] ?? '') || /i18n-ignore/.test(lines[line - 1] ?? '')
  }
  const at = (node) => `${relative(ROOT, file)}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}`
  const report = (node, msg) => {
    if (findings(file)) errors.push(`${at(node)}: ${msg}`)
  }

  // Local names bound to t, tc and tp from core/i18n.
  const fns = new Map()
  for (const st of sf.statements) {
    // Resolved against the importing file, so core's own './i18n' counts too.
    if (!ts.isImportDeclaration(st) || resolve(dirname(file), st.moduleSpecifier.text.replace(/\.ts$/, '')) !== I18N_MODULE) continue
    const named = st.importClause?.namedBindings
    if (!named || !ts.isNamedImports(named)) continue
    for (const el of named.elements) {
      const imported = (el.propertyName ?? el.name).text
      if (imported === 't' || imported === 'tc' || imported === 'tp') fns.set(el.name.text, imported)
    }
  }

  const inFunction = (node) => {
    for (let p = node.parent; p; p = p.parent) {
      if (ts.isFunctionLike(p) || ts.isClassStaticBlockDeclaration(p)) return true
    }
    return false
  }
  const insideT = (node) => {
    for (let p = node.parent; p && !ts.isStatement(p); p = p.parent) {
      if (ts.isCallExpression(p) && ts.isIdentifier(p.expression) && fns.has(p.expression.text)) return true
    }
    return false
  }
  const bare = (node, why) => {
    if (!node || ignored(node) || insideT(node)) return
    const s = literalParts(node)
    if (s !== null && readsAsText(s)) report(node, `untranslated ${why}: ${JSON.stringify(s.slice(0, 70))}`)
  }

  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression
      const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : null
      const fn = ts.isIdentifier(callee) ? fns.get(callee.text) : undefined
      if (fn) {
        if (!inFunction(node)) report(node, `${fn}() at module top level runs before the catalog loads`)
        const a = node.arguments
        let key = null
        let entry = null
        if (fn === 't') {
          key = literalText(a[0])
          if (key !== null) entry = { plural: false, vars: placeholders(key) }
        } else if (fn === 'tc') {
          const ctx = literalText(a[0])
          const s = literalText(a[1])
          if (ctx !== null && s !== null) {
            key = `${ctx}\u0004${s}`
            entry = { plural: false, vars: placeholders(s) }
          }
        } else if (fn === 'tp') {
          const one = literalText(a[1])
          const other = literalText(a[2])
          if (one !== null && other !== null) {
            key = other
            entry = { plural: true, vars: new Set([...placeholders(one), ...placeholders(other), 'n']), one }
          }
        }
        if (key === null) report(node, `${fn}() needs literal text, not an expression`)
        else {
          const prev = keys.get(key)
          if (prev && prev.plural !== entry.plural) report(node, `"${key}" is used both counted (tp) and not (t)`)
          keys.set(key, { ...entry, where: prev?.where ?? at(node), files: new Set([...(prev?.files ?? []), file]) })
        }
      } else if (name && UI_CALLS.has(name) && node.arguments[0]) bare(node.arguments[0], `${name}() text`)
      else if (name === 'setAttribute' && UI_ATTRS.has(literalText(node.arguments[0]) ?? '')) bare(node.arguments[1], `${literalText(node.arguments[0])} attribute`)
      else if (name === 'el' && node.arguments[2] && ts.isArrayLiteralExpression(node.arguments[2])) {
        for (const child of node.arguments[2].elements) bare(child, 'element text')
      } else if (name === 'el' && node.arguments[2]) bare(node.arguments[2], 'element text')
    } else if (ts.isPropertyAssignment(node)) {
      const prop = ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) ? node.name.text : null
      if (prop && UI_PROPS.has(prop)) bare(node.initializer, `${prop}`)
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(node.left)) {
      if (UI_ASSIGN.has(node.left.name.text)) bare(node.right, `${node.left.name.text}`)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
}

// Catalogs.
const catalogs = {}
for (const lang of LANGS) {
  const dir = join(SRC, 'locales', lang)
  const merged = {}
  const from = {}
  for (const name of readdirSync(dir)
    .filter((n) => n.endsWith('.json'))
    .sort()) {
    let data
    try {
      data = JSON.parse(readFileSync(join(dir, name), 'utf8'))
    } catch (e) {
      errors.push(`src/locales/${lang}/${name}: not JSON: ${e.message}`)
      continue
    }
    for (const [k, v] of Object.entries(data)) {
      if (k in merged && JSON.stringify(merged[k]) !== JSON.stringify(v)) errors.push(`src/locales/${lang}/${name}: "${k}" differs from ${from[k]}`)
      merged[k] = v
      from[k] ??= name
    }
  }
  catalogs[lang] = { merged, from }
}

if (skeleton) {
  const want = new Set(skeleton.files.map((f) => join(ROOT, f)))
  const out = {}
  for (const [k, e] of keys) {
    if (![...e.files].some((f) => want.has(f)) || k in catalogs[skeleton.lang].merged) continue
    out[k] = e.plural ? { one: e.one, other: k } : k.includes('\u0004') ? k.split('\u0004')[1] : k
  }
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`)
  process.exit(0)
}

for (const lang of LANGS) {
  const { merged, from } = catalogs[lang]
  for (const [k, e] of keys) {
    if (only && ![...e.files].some(findings)) continue
    const v = merged[k]
    if (v === undefined) {
      errors.push(`${e.where}: missing in ${lang}: ${JSON.stringify(k)}`)
      continue
    }
    if (e.plural) {
      if (typeof v !== 'object' || typeof v.one !== 'string' || typeof v.other !== 'string') {
        errors.push(`src/locales/${lang}/${from[k]}: "${k}" must be {one, other}`)
        continue
      }
      for (const form of Object.values(v))
        if (![...placeholders(form)].every((x) => e.vars.has(x))) errors.push(`src/locales/${lang}/${from[k]}: "${k}" uses a variable the English text has not`)
    } else if (typeof v !== 'string') errors.push(`src/locales/${lang}/${from[k]}: "${k}" must be a string`)
    else if (!sameSet(placeholders(v), e.vars)) errors.push(`src/locales/${lang}/${from[k]}: "${k}" has variables {${[...placeholders(v)]}} where the English has {${[...e.vars]}}`)
  }
  if (!only) for (const k of Object.keys(merged)) if (!keys.has(k)) errors.push(`src/locales/${lang}/${from[k]}: "${k}" is used nowhere in src`)
}

for (const e of errors) console.log(e)
console.log(`i18n: ${keys.size} texts, ${errors.length} problem${errors.length === 1 ? '' : 's'}${only ? ` (under ${only})` : ''}`)
process.exit(errors.length ? 1 : 0)
