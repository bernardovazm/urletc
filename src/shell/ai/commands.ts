// Reads a script into the commands it runs, the way its shell splits it, for sh and for PowerShell.
// Quotes, comments and here-documents end up where they belong, so a word in a text is not taken
// for a command. A script this cannot follow (a name held in a variable, a file it starts) is read
// as far as it goes.

/** One command of a script. */
export type Command = {
  /** Its name in lower case, without a path or .exe. */
  name: string
  /** The name as it was written. */
  as: string
  args: string[]
  /** Files it writes with > and with >>, and files it reads with <. */
  over: string[]
  onto: string[]
  reads: string[]
  /** The text of its here-documents. */
  input: string
  /** The command whose output it gets. */
  from?: Command
  /** Commands inside its words: $(…), `…` and <(…), in PowerShell also (…) and {…}. */
  inner: Command[]
  /** Started once for each of many files. */
  many?: boolean
}

// Beyond this a script nests for the sake of it, and the rest is read as plain text.
const DEEPEST = 20
const KEYWORD = /^(?:if|then|elif|else|do|while|until|time|coproc|!|\{|\})$/
const ASSIGNS = /^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/

const blank = (): Command => ({ name: '', as: '', args: [], over: [], onto: [], reads: [], input: '', inner: [] })

export const nameOf = (word: string): string =>
  word
    .replace(/^[\s\S]*[\\/]/, '')
    .replace(/\.(?:exe|com|cmd|bat)$/i, '')
    .toLowerCase()
    .replace(/^(python|pip|php|ruby|perl|lua)[\d.]+$|(?<=.)\(\)$/, '$1')

const named = (c: Command, words: string[]): Command => Object.assign(c, { name: nameOf(words[0] ?? ''), as: words[0] ?? '', args: words.slice(1) })

/** Every command of `text`, those inside others first. `plain` reads it as text in double quotes,
 *  where only what stands in $(…) or `…` runs. */
export function read(text: string, windows: boolean, nested = 0, plain = false): Command[] {
  const all: Command[] = []
  const bodies: { into: Command; end: string; expands: boolean; tabs: boolean }[] = []
  const escape = windows ? '`' : '\\'
  let i = 0
  let level = 0

  const within = (part: string, into: Command, asText = false) => {
    if (nested >= DEEPEST) return
    const found = read(part, windows, nested + 1, asText)
    into.inner.push(...found)
    all.push(...found)
  }
  const jump = (to: number, past: number) => (i = to < 0 ? text.length : to + past)
  // $(…), with `i` at the bracket.
  const run = (into: Command): string => {
    if (!windows && text.startsWith('((', i)) return (jump(text.indexOf('))', i), 2), '0')
    if (level >= DEEPEST) return '$'
    i++
    into.inner.push(...list(')'))
    return '$()'
  }
  const ticks = (into: Command): string => {
    let part = ''
    while (i < text.length && text[i] !== '`') {
      if (text[i] === '\\' && /[$`\\]/.test(text[i + 1] ?? '')) i++
      part += text[i++]
    }
    i++
    within(part, into)
    return '$()'
  }
  // Text up to `until` in which a command can still stand.
  const expand = (until: string, into: Command): string => {
    let out = ''
    while (i < text.length) {
      const ch = text[i++]
      if (ch === until) {
        if (!windows || text[i] !== until) break
        out += text[i++]
      } else if (ch === escape) {
        const next = text[i++] ?? ''
        out += next === '\n' ? '' : windows || /[$`"\\]/.test(next) ? next : ch + next
      } else if (ch === '$' && text[i] === '(') out += run(into)
      else if (ch === '`') out += ticks(into)
      else out += ch
    }
    return out
  }
  const literal = (): string => {
    let out = ''
    for (;;) {
      const to = text.indexOf("'", i)
      out += text.slice(i, to < 0 ? text.length : to)
      jump(to, 1)
      if (!windows || text[i] !== "'") return out
      out += text[i++]
    }
  }
  const hereDocument = ({ into, end, expands, tabs }: (typeof bodies)[number]) => {
    const from = i
    let stop = text.length
    for (let at = i; ;) {
      const newline = text.indexOf('\n', at)
      const line = text.slice(at, newline < 0 ? text.length : newline).trimEnd()
      i = newline < 0 ? text.length : newline
      if ((tabs ? line.replace(/^\t+/, '') : line) === end) {
        stop = at
        break
      }
      if (newline < 0) break
      at = newline + 1
    }
    const body = text.slice(from, stop)
    into.input += body
    if (expands) within(body, into, true)
  }

  function list(end = ''): Command[] {
    level++
    const own: Command[] = []
    let c = blank()
    let words: string[] = []
    let word: string | null = null
    let bare = true
    let goal: '' | 'over' | 'onto' | 'reads' | 'input' | 'body' = ''
    let tabs = false
    let piped: Command | undefined
    const put = (s: string) => {
      word = (word ?? '') + s
    }
    const quote = (s: string) => {
      put(s)
      bare = false
    }
    const endWord = () => {
      if (word === null) return
      if (goal === '') words.push(word)
      else if (goal === 'input') c.input += word
      else if (goal === 'body') bodies.push({ into: c, end: word, expands: bare, tabs })
      else c[goal].push(word)
      word = null
      bare = true
      goal = ''
    }
    const drop = () => {
      c = blank()
      words = []
      word = null
    }
    const endCommand = (pipe = false) => {
      endWord()
      let k = 0
      if (windows) while (words[k] === '.' || words[k] === 'do') k++
      else {
        if (words[0] === 'function') k = 2
        while (k < words.length && (KEYWORD.test(words[k]) || ASSIGNS.test(words[k]))) k++
      }
      if (k < words.length || c.over.length || c.onto.length || c.reads.length || c.input) {
        named(c, words.slice(k)).from = piped
        piped = pipe ? c : undefined
        own.push(c)
        all.push(c)
      }
      c = blank()
      words = []
    }
    const inside = (close: string, as: string) => {
      if (level >= DEEPEST) return endWord()
      c.inner.push(...list(close))
      put(as)
    }

    while (i < text.length) {
      const ch = text[i++]
      const next = text[i]
      if (ch === end) break
      if (ch === '\n') {
        endCommand()
        for (const b of bodies.splice(0)) hereDocument(b)
      } else if (/\s/.test(ch)) endWord()
      else if (ch === escape) {
        i++
        if (next !== '\n') quote(next ?? '')
      } else if (ch === "'") quote(literal())
      else if (ch === '"') quote(expand('"', c))
      else if (ch === '#' && word === null) jump(text.indexOf('\n', i), 0)
      else if (ch === ';') endCommand()
      else if (ch === '|') {
        if (next === '|' || next === '&') i++
        endCommand(next !== '|')
      } else if (ch === '&' && next === '&') {
        i++
        endCommand()
      } else if (ch === '&' && next !== '>') {
        // PowerShell also starts a command with it.
        if (!windows || word !== null || words.length) endCommand()
      } else if (ch === '>') {
        if (bare && /^[\d*]$/.test(word ?? '')) word = null
        endWord()
        if (next === '(' && !windows) {
          i++
          inside(')', '>()')
        } else if (next === '&' && /[\d-]/.test(text[i + 1] ?? '')) i += 2
        else {
          if (next === '>' || next === '|' || next === '&') i++
          goal = next === '>' ? 'onto' : 'over'
        }
      } else if (ch === '$' && next === '(') put(run(c))
      else if (ch === '$' && next === '{') {
        const from = i
        jump(text.indexOf('}', i), 1)
        const part = text.slice(from, i)
        put(`$${part}`)
        if (!windows && /\$\(|`/.test(part)) within(part, c, true)
      } else if (windows) {
        if (ch === '@' && /^(['"])[ \t]*\n/.test(text.slice(i, i + 80))) {
          const from = text.indexOf('\n', i) + 1
          const stop = text.indexOf(`\n${next}@`, from - 1)
          const body = text.slice(from, stop < 0 ? text.length : stop)
          jump(stop, 3)
          c.input += body
          quote(body)
          if (next === '"') within(body, c, true)
        } else if (ch === '<' && next === '#') jump(text.indexOf('#>', i), 2)
        else if (ch === '(' || ch === '{') {
          if (word === '%' || word === '?') endWord()
          inside(ch === '(' ? ')' : '}', ch === '(' ? '()' : '{}')
        } else if (ch === ')' || ch === '}') endCommand()
        else if (ch === ',') endWord()
        // What a variable is set to begins a command.
        else if (ch === '=' && words.length < 3 && /^(?:\[[^\s\]]*\]+)?\$[^\s=]*?[-+*/%]?$/.test(words.join('') + (word ?? ''))) drop()
        else put(ch)
      } else if (ch === '<') {
        if (bare && /^\d$/.test(word ?? '')) word = null
        endWord()
        if (text.startsWith('<<', i)) {
          i += 2
          goal = 'input'
        } else if (next === '<') {
          tabs = text[++i] === '-'
          if (tabs) i++
          goal = 'body'
        } else if (next === '(') {
          i++
          inside(')', '<()')
        } else if (next === '&') i += 2
        else goal = 'reads'
      } else if (ch === '$' && next === "'") {
        const from = ++i
        while (i < text.length && text[i] !== "'") i += text[i] === '\\' ? 2 : 1
        quote(text.slice(from, i++))
      } else if (ch === '`') put(ticks(c))
      else if (ch === '(' && next === ')') {
        // The name of a function.
        i++
        drop()
      } else if (ch === '(') inside(')', '()')
      else if (ch === ')')
        // A pattern of case.
        drop()
      else put(ch)
    }
    endCommand()
    level--
    return own
  }

  if (plain) expand('', blank())
  else list()
  return all
}

// ---------- commands that start others ----------

export const SHELL = /^(?:ba|z|da|a|k|fi)?sh$/
export const INTERPRETER = /^(?:python|pypy3?|node|nodejs|deno|bun|ruby|perl|php|lua|osascript|rscript)$/

// By name: options that take a value, and how many words stand before the command they start.
const STARTERS = new Map<string, [valued: RegExp | null, before: number]>()
for (const [names, valued, before] of [
  ['sudo,doas,gsudo', /^-[ugUChpRTrtD]$|^--(?:user|group|host|prompt|chdir)$/, 0],
  ['env', /^-[uC]$|^--(?:unset|chdir)$/, 0],
  ['xargs', /^-[nIPdLsEa]$|^--(?:max-args|max-procs|max-lines|delimiter|arg-file)$/, 0],
  ['nohup,command,builtin,exec,setsid,time,nice,ionice,stdbuf,caffeinate,unbuffer,busybox,toybox,fakeroot,winpty', /^-[acefinot]$/, 0],
  ['timeout,gtimeout', /^-[ks]$|^--(?:signal|kill-after)$/, 1],
  ['chroot,taskset,flock,direnv exec', /^-[wE]$/, 1],
  ['docker exec,docker container exec,podman exec,nerdctl exec', /^-[uwe]$|^--(?:user|workdir|env|env-file|detach-keys)$/, 1],
  ['docker run,docker container run,podman run,nerdctl run', /^-(?!(?:[ditPqh]+|-(?:rm|init|detach|interactive|tty|privileged|read-only|publish-all|quiet))$)/, 1],
  [
    'docker compose exec,docker compose run,docker-compose exec,docker-compose run,podman compose exec,podman compose run',
    /^-[uwevpl]$|^--(?:user|workdir|env|volume|publish|entrypoint|name|index|label)$/,
    1,
  ],
  ['kubectl exec,oc exec', /^-[nc]$|^--(?:namespace|container|context)$/, 1],
  ['npx,bunx,pnpx,uvx,npm exec,pnpm exec,pnpm dlx,yarn exec,yarn dlx,bun x', /^-p$|^--(?:package|from|with)$/, 0],
  ['uv run,poetry run,pipenv run,pipx run,pdm run,bundle exec,mise exec,conda run,mamba run', /^-[np]$|^--(?:with|python|extra|group|package|project|directory|spec|name)$/, 0],
  ['wsl', /^-[du]$|^--(?:distribution|user|cd)$/, 0],
] as [string, RegExp | null, number][])
  for (const name of names.split(',')) STARTERS.set(name, [valued, before])

// Options before a subcommand that take a value, as in `git -C dir status`.
const LEADING = /^-[CcHnwo]$|^--(?:git-dir|work-tree|namespace|context|host|config|kubeconfig|cluster|prefix|filter|cwd|project|profile|region|output|manifest-path)$/

/** What is left of `args` after options, assignments and `before` other words. */
function after(args: string[], valued: RegExp | null, before = 0): string[] {
  let k = 0
  for (let left = before; k < args.length; k++) {
    if (args[k] === '--') return args.slice(k + 1)
    if (/^-./.test(args[k])) k += valued?.test(args[k]) ? 1 : 0
    else if (!ASSIGNS.test(args[k]) && left-- <= 0) break
  }
  return args.slice(k)
}

/** The arguments of `c` from its subcommand on. */
export const fromSubcommand = (c: Command): string[] => after(c.args, LEADING)

/** What a plain echo, printf or cat puts out, or '' when that is not in the script. */
export function printed(c: Command | undefined): string {
  if (!c) return ''
  if (/^(?:echo|printf|write-output|write-host)$/.test(c.name)) return c.args.filter((a) => !/^-[neE]+$/.test(a)).join(' ')
  if (c.name === 'cat' && !c.args.length) return c.input
  return ''
}

const CODE_OPTION = /^-\w*[cemrpE]$|^--(?:eval|print|exec)$/

/** Whether a shell or an interpreter runs what comes in, not a file or an argument. */
export const runsInput = (c: Command): boolean =>
  SHELL.test(c.name)
    ? !c.args.some((a) => /^-\w*c$/.test(a)) && (c.args.some((a) => /^-\w*s$/.test(a)) || !c.args.some((a) => !/^[-+]/.test(a)))
    : INTERPRETER.test(c.name) && !c.args.some((a) => CODE_OPTION.test(a)) && !c.args.some((a) => !a.startsWith('-') && a !== 'run')

/** The code an interpreter is handed as an argument or as its input. */
export function codeOf(c: Command): string {
  if (!INTERPRETER.test(c.name)) return ''
  if (runsInput(c)) return c.input || printed(c.from)
  const k = c.args.findIndex((a) => CODE_OPTION.test(a) || a === 'eval')
  return k < 0 || c.args[k] === '-m' ? '' : c.args.slice(k + 1).join('\n')
}

/** The scripts a command is handed as text, and whether they are for Windows. */
function scriptsOf(c: Command): [text: string, windows: boolean][] {
  const { name, args } = c
  const option = (rx: RegExp) => args.findIndex((a) => rx.test(a))
  if (SHELL.test(name)) {
    const k = option(/^-\w*c$/)
    if (k >= 0) return [[args.slice(k + 1).find((a) => !a.startsWith('-')) ?? '', false]]
    return runsInput(c) ? [[c.input || printed(c.from), false]] : []
  }
  if (name === 'eval') return [[args.join(' '), false]]
  if (name === 'ssh') return [[after(args, /^-[bcDEeFIiJLlmOopQRSWw]$/, 1).join(' ') || c.input, false]]
  if (name === 'watch') return [[after(args, /^-[nq]$|^--interval$/).join(' '), false]]
  if (name === 'su' || name === 'runuser') {
    const k = option(/^-\w*c$|^--command$/)
    return k < 0 ? [] : [[args[k + 1] ?? '', false]]
  }
  if (name === 'powershell' || name === 'pwsh') {
    const k = option(/^-c(?:ommand)?$/i)
    return k < 0
      ? []
      : [
          [
            args
              .slice(k + 1)
              .join(' ')
              // Quotes of its own, inside those of -ArgumentList.
              .replace(/^\s*(["'])([\s\S]*)\1\s*$/, '$2'),
            true,
          ],
        ]
  }
  if (name === 'iex' || name === 'invoke-expression') return [[args.join(' '), true]]
  if (name === 'cmd' || name === 'forfiles') {
    const k = option(/^\/[ck]$/i)
    // An apostrophe is no quote there.
    return k < 0
      ? []
      : [
          [
            args
              .slice(k + 1)
              .join(' ')
              .replace(/'/g, ''),
            true,
          ],
        ]
  }
  return []
}

/** The words of commands that `c` starts, each with whether it is one per file. */
function startedBy(c: Command, windows: boolean): [words: string[], many: boolean][] {
  const { name, args } = c
  if (name === 'find' || name === 'fd' || name === 'fdfind') {
    const out: [string[], boolean][] = []
    for (let k = 0; k < args.length; k++) {
      if (!(name === 'find' ? /^-(?:exec|ok)(?:dir)?$/ : /^(?:-[xX]|--exec(?:-batch)?)$/).test(args[k])) continue
      const from = k + 1
      while (k < args.length && (name !== 'find' || (args[k] !== ';' && args[k] !== '+'))) k++
      out.push([args.slice(from, k), true])
    }
    return out
  }
  if (name === 'python' && args[0] === '-m') return [[args.slice(1), false]]
  if (windows && (name === 'start-process' || name === 'saps' || name === 'start')) {
    const PARAMETER = /^-(?:filepath|argumentlist|args|wait|verb|nonewwindow|passthru|windowstyle|workingdirectory|credential|redirect\w+|erroraction|usenewenvironment)$/i
    const words: string[] = []
    const given: string[] = []
    let into: string[] | null = words
    for (let k = 0; k < args.length; k++) {
      if (!PARAMETER.test(args[k])) into?.push(args[k])
      else into = /^-arg/i.test(args[k]) ? given : /^-(?:filepath|wait|nonew|passthru|usenew)/i.test(args[k]) ? words : null
    }
    // The first word is the program, words after it are its arguments.
    return words.length ? [[[words[0], ...[...words.slice(1), ...given].flatMap((a) => a.split(/\s+/))], false]] : []
  }
  if (windows && name === 'for') return [[args.slice(args.indexOf('do') + 1 || args.length), false]]
  if (windows && name === 'if') {
    const rest = args.slice(args.findIndex((a) => !/^(?:\/i|not)$/i.test(a)))
    return [[/^(?:exist|errorlevel|defined)$/i.test(rest[0] ?? '') ? rest.slice(2) : /==/.test(rest[0] ?? '') ? rest.slice(1) : [], false]]
  }
  return []
}

/** `c` and every command it starts through another: sudo, xargs, find -exec, sh -c and the like.
 *  What only passes a command on is left out. */
export function follow(c: Command, windows: boolean, deep = 0): Command[] {
  if (deep >= DEEPEST) return [c]
  const on = (words: string[], many = false): Command[] =>
    words.length ? follow(named({ ...c, many: c.many || many }, [words[0].replace(/^(@?[^@\s]+)@[\w.^~-]+$/, '$1'), ...words.slice(1)]), windows, deep + 1) : []
  const sub = fromSubcommand(c)
  for (const key of [`${c.name} ${sub.slice(0, 2).join(' ')}`, `${c.name} ${sub[0] ?? ''}`, c.name]) {
    const starter = STARTERS.get(key)
    if (!starter || (c.name === 'command' && /^-[vV]/.test(c.args[0] ?? '')) || c.args[0] === '--unregister') continue
    const skipped = key.split(' ').length - 1
    return on(after(skipped ? sub.slice(skipped) : c.args, ...starter), c.name === 'xargs')
  }
  return [
    c,
    ...startedBy(c, windows).flatMap(([words, many]) => on(words, many)),
    ...scriptsOf(c).flatMap(([text, win]) => (text ? read(text, win, deep + 1).flatMap((x) => follow(x, win, deep + 1)) : [])),
  ]
}
