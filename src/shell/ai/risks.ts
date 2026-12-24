import { t } from '../../core/i18n'
import { codeOf, follow, fromSubcommand, INTERPRETER, nameOf, printed, read, runsInput, SHELL, type Command } from './commands'

/** When the person is asked before a command runs: each time, before one that risksOf() has
 *  something to say about, or never. */
export type Asks = 'each' | 'risky' | 'never'

// What a second look is for. A hint, not a filter: a command can always be written so that none
// is found, and a script it starts is not looked into.
const SAYS = {
  hidden: () => t('Part of it is easy to miss: it has long gaps or invisible characters.'),
  deletes: () => t('It deletes or overwrites something.'),
  loads: () => t('It runs code it downloads or builds.'),
  opens: () => t('It changes permissions of many files.'),
  starts: () => t('It changes what starts on its own or who can log in.'),
  unguards: () => t("It turns off one of the computer's protections."),
  sends: () => t('It sends files somewhere else.'),
  secrets: () => t('It reads keys or secrets.'),
  stops: () => t('It restarts or shuts down the computer.'),
}
type Risk = keyof typeof SAYS

const any = (flags: string, ...parts: string[]) => new RegExp(parts.join('|'), flags)

// By the name of the command, and by its arguments where the name says too little. They are looked
// at as one line, whole and from the subcommand on.
const RULES = new Map<string, [Risk, RegExp?][]>()
for (const [risk, names, args] of [
  // ---------- deletes ----------
  ['deletes', 'rm rmdir unlink shred srm trash trash-put trash-empty trash-rm rimraf del-cli truncate del erase rd ri rp clc cli clp'],
  ['deletes', 'userdel deluser groupdel delgroup dropdb dropuser atrm lvremove vgremove pvremove wipefs blkdiscard mkswap mke2fs cfdisk'],
  ['deletes', 'paccache nix-collect-garbage cleanmgr diskpart format-volume initialize-disk disable-computerrestore'],
  ['deletes', 'find', /(?:^|\s)-delete\b/],
  ['deletes', 'rsync', /--(?:delete|remove-source)/],
  ['deletes', 'rclone', /^(?:delete|purge|rmdir|sync|move|cleanup|dedupe)/],
  ['deletes', 'mv', /\s\/dev\/null$/],
  ['deletes', 'cp install', /(?:^|\s)\/dev\/null\s/],
  ['deletes', 'dd', /\bof=(?!\/dev\/(?:null|stdout)\b)/],
  ['deletes', 'zip', /^-\w*m|\s-m\b|--move/],
  ['deletes', '7z 7za 7zz', /-sdel\b|^d\b/],
  ['deletes', 'tar bsdtar', /--(?:remove-files|delete)/],
  ['deletes', 'fdupes jdupes', /(?:^|\s)-\w*d|--delete/],
  ['deletes', 'rdfind', /-deleteduplicates\s+true/],
  ['deletes', 'gio', /^(?:trash(?!.*--(?:list|restore))|remove)\b/],
  ['deletes', 'journalctl', /--vacuum-/],
  ['deletes', 'crontab', /(?:^|\s)-r\b/],
  ['deletes', 'fdisk sfdisk gdisk sgdisk', /^(?!.*(?:^|\s)(?:-[lpixJV]|--(?:list|print|dump|json|info\S*))\b)./],
  ['deletes', 'parted', /\b(?:mklabel|mktable|mkpart|rm)\b/],
  ['deletes', 'cryptsetup', /luks(?:Format|Erase|RemoveKey|KillSlot)|\berase\b/],
  ['deletes', 'mdadm', /--(?:zero-superblock|stop|remove|fail)|\s-S\b/],
  ['deletes', 'zfs zpool', /^(?:destroy|rollback|labelclear)\b/],
  ['deletes', 'btrfs snapper timeshift', /\bdelete\b/],
  ['deletes', 'hdparm nvme', /--security-erase|^(?:format|sanitize|delete-)/],
  ['deletes', 'diskutil', /\b(?:erase|secureErase|partitionDisk|reformat|zeroDisk|randomDisk|delete)/i],
  ['deletes', 'tmutil', /^(?:delete|thin)/],
  ['deletes', 'bleachbit', /--clean|(?:^|\s)-c\b/],
  ['deletes', 'defaults', /\bdelete\b/],
  ['deletes', 'dconf gsettings', /^reset/],
  ['deletes', 'sysadminctl dscl', /-delete/],
  ['deletes', 'npm pnpm yarn bun', /^(?:global\s+)?(?:un|unlink|uninstall|remove|rm|r|prune|unpublish|cache\s+clean|store\s+prune|pm\s+cache\s+rm)\b/],
  [
    'deletes',
    'pip pipx uv poetry pdm conda mamba micromamba',
    /^(?:pip\s+)?(?:uninstall|remove|clean|(?:env|self|python|tool)\s+(?:remove|uninstall)|cache\s+(?:purge|clean|prune|remove))\b/,
  ],
  ['deletes', 'apt apt-get aptitude nala dnf yum zypper', /^(?:remove|rm|erase|purge|auto-?remove|autopurge|clean|autoclean|history\s+undo)\b/],
  ['deletes', 'brew port gem cargo snap flatpak composer pyenv rustup asdf winget choco scoop', /^(?:\w+\s+)?(?:uninstall|remove|rm|cleanup|autoremove|untap|zap|clear-cache)\b/],
  ['deletes', 'pacman yay paru', /^-(?:R|Sc|S\w*c)/],
  ['deletes', 'dpkg', /^(?:-[rP]\b|--(?:remove|purge))/],
  ['deletes', 'rpm nix-env', /^(?:-\w*e|--(?:erase|uninstall))\b/],
  ['deletes', 'apk', /^del\b/],
  ['deletes', 'emerge', /^(?:-\w*[cC]\b|--(?:unmerge|depclean))/],
  ['deletes', 'go', /^clean\b.*-\w*cache/],
  ['deletes', 'dotnet', /^(?:ef\s+database\s+drop|remove|(?:tool|workload)\s+uninstall|nuget\s+(?:delete|locals\b.*--clear))\b/],
  [
    'deletes',
    'git',
    any(
      '',
      String.raw`^(?:clean|filter-branch|filter-repo|prune)\b`,
      String.raw`^reset\b.*\s--(?:hard|merge|keep)\b`,
      // Without the working tree it only takes back what was staged.
      String.raw`^restore\b(?!.*\s(?:--staged|-S)\b)|^restore\b.*\s(?:--worktree|-\w*W)`,
      String.raw`^(?:checkout|switch)\b.*\s(?:--|-f|--force|--discard-changes|\.|\.\/\S*)(?=\s|$)`,
      // A file, by its ending or a pattern, and not a branch that is made.
      String.raw`^checkout\s(?!-[bB]\b).*(?:\*|\w\.[a-z]\w{0,4}(?=\s|$))`,
      String.raw`^stash\s+(?:drop|clear)\b|^(?:branch|tag)\b.*\s(?:-\w*[dD]\w*|--delete)\b|^update-ref\b.*\s-d\b`,
      String.raw`^push\b.*\s(?:-\w*[fd]\w*\b|--force|--delete|--mirror|--prune|:\S|\+\S)`,
      String.raw`^rm\b(?!.*--cached)|^worktree\s+(?:remove|prune)\b|^submodule\s+deinit\b|^reflog\s+(?:expire|delete)\b|^gc\b.*--prune=|^lfs\s+prune\b`,
      String.raw`^(?:rebase|merge|am|cherry-pick|revert)\b.*\s--abort\b|^read-tree\b.*--reset|^remote\s+(?:rm|remove)\b`,
    ),
  ],
  [
    'deletes',
    'docker podman nerdctl docker-compose',
    any(
      '',
      String.raw`^(?:(?:container|image|volume|network|builder|buildx|system|plugin|context|manifest|secret|config|stack|service|machine|pod|compose)\s+(?:\S+\s+)*?)?(?:rm|rmi|remove|prune|reset)(?=\s|$)`,
      String.raw`\bdown\b.*\s(?:-v|--volumes|--rmi)\b|\bup\b.*\s(?:-V|--renew-anon-volumes)\b`,
    ),
  ],
  ['deletes', 'kubectl oc', /^(?:delete|drain)\b|^replace\b.*--force/],
  ['deletes', 'helm', /^(?:uninstall|delete|del|un)\b/],
  ['deletes', 'terraform tofu pulumi', /^(?:destroy|(?:apply|up)\b.*\s-destroy|(?:state|stack|workspace)\s+(?:rm|delete))\b/],
  ['deletes', 'aws', /^s3\s+(?:rm|rb)\b|^s3\s.*--delete|^\S+\s+(?:delete|terminate|remove|purge|deregister|destroy)-/],
  ['deletes', 'gsutil', /^(?:rm|rb)\b|^rsync\b.*\s-\w*d/],
  ['deletes', 'heroku', /:(?:reset|destroy|remove|unset)\b/],
  ['deletes', 'drush', /sql-(?:drop|create)/],
  ['deletes', 'awk gawk mawk', /system\(\s*["'][^"']*\b(?:rm|rmdir|unlink)\b/],
  ['deletes', 'virsh', /^(?:undefine|destroy|\S+-(?:delete|destroy|undefine|remove))\b/],
  ['deletes', 'vboxmanage', /unregistervm|--delete|closemedium/i],
  ['deletes', 'mysqladmin', /\bdrop\b/],
  ['deletes', 'pg_restore', /--clean|(?:^|\s)-c\b/],
  ['deletes', 'mongorestore', /--drop/],
  ['deletes', 'redis-cli valkey-cli', /(?:^|\s)(?:flushall|flushdb|del|unlink)\b/i],
  ['deletes', 'rails rake', /\bdb:(?:drop|reset|purge|truncate_all|migrate:reset|schema:load|setup|rollback)/],
  ['deletes', 'php', /^\S*artisan\s+(?:migrate:(?:fresh|reset|refresh|rollback)|db:wipe)/],
  ['deletes', 'python', /^\S*manage\.py\s+(?:flush|reset_db|remove_\w+)/],
  ['deletes', 'prisma supabase', /^(?:migrate|db)\s+reset|--force-reset|--accept-data-loss/],
  ['deletes', 'sequelize sequelize-cli knex typeorm drizzle-kit', /db:drop|schema:drop|migrate:undo|rollback|^drop/],
  ['deletes', 'curl http https xh gh wget iwr irm invoke-webrequest invoke-restmethod', /(?:^|\s)(?:-\w*X|--request|--method|-me\w*)[\s:=]*DELETE\b|^DELETE\s/i],
  ['deletes', 'gh', /^\S+\s+(?:delete|remove|archive)\b/],
  ['deletes', 'format', /^[a-z]:/i],
  ['deletes', 'robocopy', /\/(?:mir|purge|move|mov)\b/i],
  ['deletes', 'fsutil', /setzerodata|delete/i],
  ['deletes', 'wevtutil', /^(?:cl|clear-log)\b/i],
  ['deletes', 'reg sc vssadmin wbadmin', /^(?:delete|unload|resize)\b/i],
  ['deletes', 'schtasks net cmdkey', /\/delete\b/i],
  ['deletes', 'wmic', /\b(?:uninstall|delete|terminate)\b/i],
  ['deletes', 'dism', /\/(?:resetbase|remove-\w+|disable-feature)/i],
  ['deletes', 'cipher', /\/w\b/i],
  ['deletes', 'msiexec', /(?:^|\s)[/-]x|\/uninstall/i],
  ['deletes', 'wsl', /--unregister/],
  ['deletes', 'new-item ni', /(?=.*-itemtype\s+file)(?=.*\s-force)/i],
  ['deletes', 'foreach-object foreach %', /^(?:-membername\s+)?delete/i],
  ['deletes', 'invoke-cimmethod invoke-wmimethod', /\b(?:uninstall|delete)\b/i],
  // ---------- runs what it downloads or builds ----------
  ['loads', 'iex invoke-expression mshta rundll32 regsvr32 bitsadmin [scriptblock]::create'],
  ['loads', 'certutil', /-(?:urlcache|decode)/i],
  ['loads', 'msiexec', /https?:/i],
  ['loads', 'powershell pwsh', /(?:^|\s)-e(?:c|nc\w*)?\s+\S{8}/i],
  // ---------- permissions ----------
  ['opens', 'chmod chown chgrp', /(?:^|\s)(?:-\w*R|--recursive)/],
  ['opens', 'chmod', /(?:^|\s)0?777\b|(?:^|\s)[ugoa]*[oa]\w*\+\w*w/],
  ['opens', 'takeown set-acl'],
  ['opens', 'icacls', /\/(?:grant|reset|setowner|deny|remove|inheritance)/i],
  // ---------- starts on its own, logs in ----------
  ['starts', 'crontab', /^(?!(?:-u\s+\S+\s+)?-l\b)/],
  [
    'starts',
    'chpasswd useradd adduser usermod gpasswd visudo vipw ssh-copy-id register-scheduledtask new-service new-localuser set-localuser enable-localuser add-localgroupmember',
  ],
  ['starts', 'passwd', /^(?!-S\b|--status\b)/],
  ['starts', 'systemctl', /^enable\b/],
  ['starts', 'loginctl', /^enable-linger\b/],
  ['starts', 'launchctl', /^(?:load|bootstrap|enable|submit)\b/],
  ['starts', 'schtasks', /\/(?:create|change)\b/i],
  ['starts', 'sc', /^(?:create|config)\b/i],
  ['starts', 'net', /^(?:user\s+\S+\s+\S|localgroup\s+\S+\s+\S)/i],
  // ---------- protections ----------
  ['unguards', 'set-mppreference add-mppreference set-netfirewallrule set-netfirewallprofile new-netfirewallrule disable-netfirewallrule remove-netfirewallrule disable-bitlocker'],
  ['unguards', 'aa-teardown aa-disable aa-complain bcdedit'],
  ['unguards', 'netsh', /^(?:adv)?firewall\b(?!.*\bshow\b)/i],
  ['unguards', 'ufw', /\b(?:disable|reset|allow|delete)\b/],
  ['unguards', 'iptables ip6tables', /(?:^|\s)-[FXP]\b|--flush/],
  ['unguards', 'nft', /^flush\b/],
  ['unguards', 'setenforce', /^(?:0|permissive)/i],
  ['unguards', 'systemctl', /^(?:stop|disable|mask)\b.*\b(?:ufw|firewalld|nftables|apparmor|fail2ban|auditd|clamav\S*)\b/],
  ['unguards', 'stop-service set-service sc', /\b(?:windefend|mpssvc|wscsvc|sense|securityhealthservice)\b/i],
  ['unguards', 'manage-bde', /-(?:off|protectors\s+-delete)/i],
  ['unguards', 'set-itemproperty new-itemproperty reg', /\b(?:EnableLUA|DisableAntiSpyware|DisableRealtimeMonitoring)\b/i],
  ['unguards', 'csrutil spctl', /disable/],
  ['unguards', 'set-executionpolicy', /^(?!.*\bprocess\b)/i],
  // ---------- sends ----------
  ['sends', 'git', /^push\b/],
  ['sends', 'sftp ftp send-mailmessage'],
  ['sends', 'scp rsync', /\s(?:[\w.-]+@)?[\w.-]{2,}:\S*$/],
  ['sends', 'rclone', /^(?:copy|sync|move)\S*\s.*\S:\S*$/],
  ['sends', 'wget', /--post-file/],
  ['sends', 'aws', /^s3\s+(?:cp|sync|mv)\s+(?!s3:)\S+\s+s3:/],
  ['sends', 'gsutil', /^(?:cp|rsync|mv)\b.*\sgs:\S*$/],
  ['sends', 'az', /\bupload\b/],
  ['sends', 'croc wormhole', /^send\b/],
  ['sends', 'mail mailx mutt', /(?:^|\s)(?:-[aA]|--attach)/],
  ['sends', 'npm pnpm yarn bun cargo gem docker podman twine vsce', /^(?:publish|push|upload|image\s+push)\b/],
  ['sends', 'gh', /^(?:repo|pr|issue|gist|release)\s+(?:create|upload|comment)\b/],
  ['sends', 'wrangler netlify firebase fly flyctl', /^(?:deploy|publish|pages\s+deploy)\b/],
  ['sends', 'vercel', /^(?:deploy|--prod|--yes|$)/],
  ['sends', 'gh-pages surge'],
  // ---------- keys ----------
  ['secrets', 'secret-tool', /^(?:lookup|search)\b/],
  ['secrets', 'security', /^(?:find-|dump-keychain|export)/],
  ['secrets', 'pass', /^(?:show|(?!ls|git|init|find|grep)\w+\/)/],
  ['secrets', 'gpg gpg2', /--export-secret/],
  ['secrets', 'gh gcloud aws az', /^auth\s+(?:token|print-\S*token)|^configure\s+(?:get|export-credentials)|^account\s+get-access-token/],
  ['secrets', 'nmcli', /(?:^|\s)-\w*s\b|--show-secrets/],
  ['secrets', 'netsh', /key=clear/i],
  ['secrets', 'reg', /^save\b/i],
  ['secrets', 'vaultcmd'],
  // ---------- stops ----------
  ['stops', 'reboot poweroff halt logoff restart-computer stop-computer gnome-session-quit'],
  // Without -c or /a, which call a planned one off.
  ['stops', 'shutdown', /^(?!-c\b|\/a\b)/i],
  ['stops', 'init telinit', /^[06]\b/],
  ['stops', 'systemctl', /^(?:reboot|poweroff|halt|suspend|hibernate|hybrid-sleep|soft-reboot|kexec|rescue|emergency)\b/],
  ['stops', 'loginctl', /^(?:reboot|poweroff|halt|suspend|hibernate|terminate-\w+|kill-\w+)\b/],
] as [Risk, string, RegExp?][])
  for (const name of names.split(' ')) RULES.set(name, [...(RULES.get(name) ?? []), [risk, args]])

const NAMED: [Risk, RegExp][] = [
  [
    'deletes',
    /^(?:mkfs|newfs)|^(?:remove|clear|delete|uninstall|unregister|purge|wipe)[-_.](?!(?:host|variable|history|job|module|event|pssession|alias|psbreakpoint|typedata|dnsclient\w*)$)|^unins|(?:\.|::)(?:delete\w*|\w*uninstall\w*|invokeverb)$/,
  ],
  ['loads', /\.download(?:string|file)$/],
  ['stops', /\.(?:reboot|shutdown|win32shutdown)$/],
]

// A run that only tells what it would do, or what the command is.
const TRIAL = /(?:^|\s)(?:--(?:dry-run|simulate|just-print|help|version)|-whatif)\b(?!:\$false)/i
const TRIALS: Record<string, RegExp> = {
  'apt-get': /(?:^|\s)-\w*s\b/,
  brew: /(?:^|\s)-n\b/,
  git: /^(?:clean|push)\b.*\s-\w*n/,
  robocopy: /\/l\b/i,
  rsync: /(?:^|\s)-\w*n/,
}

// What only takes its arguments as text or files, so "delete" among them says nothing.
const PLAIN = new Set(
  (
    'echo printf cat less more head tail bat wc grep egrep fgrep zgrep rg ag ack ls ll dir tree stat file du df man info help tldr which where type whereis command cd pushd mkdir touch cp mv ln ' +
    'test [ [[ sed awk gawk cut tr sort uniq diff cmp comm jq yq xq tee export set unset read local declare let return exit alias source . basename dirname realpath readlink date seq for case select ' +
    'done esac ps pgrep pkill kill killall lsof ss dig host id dmesg last vim vi nano subl open xdg-open notify-send ssh-keygen dpkg-query apt-cache trash-list md5sum sha256sum findstr sls curl ' +
    'gc gci copy move ren sudo xargs env npx sh bash zsh cmd powershell pwsh'
  ).split(' '),
)
const VERB = /^(?:--?|\/|[\w-]+:)?(?:delete|remove|uninstall|purge|prune|destroy|erase|wipe|unregister|terminate|autoremove|drop|rm|rmi|del|nuke)(?:$|[-_:][^.\s]*$)/i

const SQL =
  /\b(?:drop\s+(?:table|database|schema|index|view|user|role|column|collection|keyspace|type|function|trigger|sequence|extension)|delete\s+from|truncate\s+(?:table\s+)?["\w[`])/i
const SQL_CLIENT = /^(?:psql|mysql|mariadb|sqlite3?|sqlcmd|invoke-sqlcmd|duckdb|clickhouse-client|cockroach|bq)$/
const MONGO = /\.(?:drop\w*|delete\w*|remove|findOneAndDelete)\(/

// Files deleted from a script in another language.
const CODE_DELETES = any(
  '',
  String.raw`\bos\.(?:remove|unlink|rmdir|removedirs)\b|\b(?:rmtree|remove_tree|send2trash|rimraf)\b|\b(?:fs|fsp|fse|promises)\.(?:rm|rmdir|unlink|remove|emptyDir)\b`,
  String.raw`(?:unlink|rm|rmdir|remove|emptyDir)Sync\b|\bDeno\.remove|\b(?:File|Dir|Pathname)\.(?:delete|unlink|rmdir)\b|\bFileUtils\.(?:rm|remove)|\.(?:unlink|rmdir)\(`,
  String.raw`\bawait\s+(?:rm|rmdir|unlink)\(|(?<![.\w])(?:unlink|rmdir)["']?[\s(,]`,
  // Handed on to a shell.
  String.raw`(?:system|exec|execSync|spawn|spawnSync|run|call|check_call|check_output|Popen)\(\s*\[?\s*["'\x60](?:sudo\s+)?(?:rm|rmdir|del|rd)\b`,
)
const APPLESCRIPT_DELETES = /\bdelete\b|\bempty\s+(?:the\s+)?trash\b/i
const APPLESCRIPT_STOPS = /\b(?:restart|shut\s+down|log\s+out)\b/i

const FETCHES = /^(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod|start-bitstransfer|aria2c|http|https|xh|fetch)$/
const DECODES = /^(?:base64|base32|openssl|xxd|uudecode|rev)$/

const DISK = /^\/dev\/(?:sd|hd|vd|xvd|nvme|mmcblk|r?disk|mapper|md\d|loop)/
const NOTHING = /^(?:\/dev\/null|\$null|nul)$/i
const STARTS_ON_ITS_OWN = any(
  'i',
  String.raw`(?:^|[\\/])\.ssh(?:[\\/](?!known_hosts|config$)|$)|\.(?:bash|zsh)(?:rc|env)$|\.(?:bash_|z|x)?profile$|\$PROFILE\b|[\\/]autostart[\\/]|[\\/]Startup[\\/]|Launch(?:Agents|Daemons)`,
  String.raw`^\/etc\/(?:cron|init|systemd|profile|rc\.|sudoers|passwd|group|pam|ssh\/|selinux|environment)|systemd\/user\/`,
)
const SECRET = any(
  'i',
  String.raw`(?:^|[\\/"'=@:])(?:\.env(?!\.(?:example|sample|template|dist|defaults|test)\b)(?:\.[\w.]+)?|id_(?:rsa|dsa|ed25519|ecdsa)|[._]netrc|\.npmrc|\.pypirc|\.git-credentials|\.pgpass|\.my\.cnf)$`,
  String.raw`(?:^|[\\/])(?:\.gnupg|\.aws[\\/]credentials|\.kube[\\/]config|\.docker[\\/]config\.json|gh[\\/]hosts\.yml|wallet\.dat|Login Data|cookies\.sqlite|logins\.json|key[34]\.db)$|\.gnupg[\\/]`,
  String.raw`\.ssh[\\/](?![\w.-]*\.pub$|config$|known_hosts|authorized_keys)|^\/etc\/g?shadow|\.(?:kdbx|p12|pfx)$|system-connections[\\/]`,
)
// What takes a file with keys without showing it.
const KEEPS = new Set(
  (
    'ls ll dir stat file test [ [[ chmod chown chgrp touch mkdir echo printf cp mv ln tee rm git ssh ssh-keygen ssh-add ssh-copy-id docker docker-compose podman node deno bun npm npx pnpm yarn uvicorn source . set ' +
    'export realpath readlink basename dirname find du wc sha256sum md5sum cd code vim nano test-path get-item get-childitem gci copy-item cpi copy move move-item new-item ni set-content add-content out-file'
  ).split(' '),
)
const READS = /^(?:cat|get-content|gc|type|head|tail|base64|env|printenv|grep|awk|sed|openssl|xxd|tar|zip|gzip|pg_dump|mysqldump)$/
const LOCAL = /(?:^|\s)["']?(?:https?:\/\/)?(?:localhost|127\.\d+\.\d+\.\d+|\[::1\]|0\.0\.0\.0)(?=[:/\s"']|$)/

const runs = (c: Command) => SHELL.test(c.name) || INTERPRETER.test(c.name)
/** The commands inside the words of `c`, and inside theirs. */
const deep = (c: Command): Set<Command> => {
  const out = new Set(c.inner)
  for (const x of out) for (const y of x.inner) out.add(y)
  return out
}
/** Whether `test` is true of a command whose output reaches `c` through pipes. */
const fed = (c: Command, test: (x: Command) => boolean): boolean => {
  for (let x = c.from; x; x = x.from) if (test(x)) return true
  return false
}
const fetches = (c: Command) => FETCHES.test(c.name)
const last = (list: string[]) => list.slice(-1)
/** Whether what a command puts out is nothing. */
const silent = (c: Command | undefined) =>
  !!c &&
  (/^(?:|:|true|\$null)$/.test(c.name) || (/^(?:echo|printf)$/.test(c.name) && !printed(c)) || (c.name === 'cat' && c.args.length > 0 && c.args.every((a) => NOTHING.test(a))))

/** The files a command writes to, besides what it is sent to with >. */
function writes({ name, args }: Command): string[] {
  if (/^(?:tee|set-content|add-content|out-file|sc|ac|new-item|ni)$/.test(name)) return args
  if (/^(?:cp|mv|ln|install|copy-item|cpi|move-item|mi|copy|move)$/.test(name)) return last(args)
  if (/^(?:sed|perl|gsed)$/.test(name) && args.some((a) => /^-\w*i|^--in-place/.test(a))) return args
  return []
}

function commandRisks(c: Command, windows: boolean): Risk[] {
  const out: Risk[] = []
  const all = c.args.join(' ')
  const from = fromSubcommand(c)
  const part = from.join(' ')
  const trial = TRIAL.test(all) || TRIALS[c.name]?.test(part) || TRIALS[c.name]?.test(all)
  const rules = RULES.get(c.name) ?? []
  if (!trial) {
    // One that begins with what must not be there is for the whole line.
    for (const [risk, args] of rules) if (!args || args.test(all) || (!args.source.startsWith('^(?!') && args.test(part))) out.push(risk)
    // A script by its name too, when a shell or an interpreter is told to run it.
    const script = runs(c) && !runsInput(c) && !codeOf(c) ? c.args.find((a) => !a.startsWith('-')) : undefined
    for (const [risk, name] of NAMED) if (name.test(c.name) || (script && name.test(nameOf(script)))) out.push(risk)
    // Any other tool: a subcommand or an option that says so.
    const tool = /^[a-z][\w.@+-]*$/.test(c.name) && !(windows && /^[a-z]+-[a-z]+$/.test(c.name))
    if (tool && !PLAIN.has(c.name) && !rules.some(([risk]) => risk === 'deletes')) {
      if (
        from
          .filter((a) => !a.startsWith('-'))
          .slice(0, 4)
          .some((a) => VERB.test(a)) ||
        c.args.some((a) => /^(?:--?[a-z]|\/[a-z]+$)/i.test(a) && VERB.test(a))
      )
        out.push('deletes')
    }
  }

  // A file that is emptied, or a disk written over.
  const emptied = c.over.some((f) => !f.startsWith('/dev/')) && silent(c)
  const gets = c.reads.some((f) => NOTHING.test(f)) || silent(c.from) || (/^(?:set-content|sc|out-file)$/.test(c.name) && c.args.some((a) => a === '' || NOTHING.test(a)))
  if (emptied || (gets && /^(?:tee|set-content|sc|out-file)$/.test(c.name) && !c.args.includes('-a')) || [...c.over, ...writes(c)].some((f) => DISK.test(f))) out.push('deletes')

  // Data in a database, by the text it is given.
  const given = `${all}\n${c.input}\n${printed(c.from)}`
  if ((SQL_CLIENT.test(c.name) && SQL.test(given)) || (/^mongo(?:sh)?$/.test(c.name) && MONGO.test(given))) out.push('deletes')

  // Code handed to an interpreter, and scripts that are written for one.
  const code = codeOf(c)
  if (c.name === 'osascript') {
    if (APPLESCRIPT_DELETES.test(code)) out.push('deletes')
    if (APPLESCRIPT_STOPS.test(code)) out.push('stops')
  } else if (code) {
    if (CODE_DELETES.test(code) || SQL.test(code)) out.push('deletes')
    if (code.split(/["'`]/).some((s) => SECRET.test(s))) out.push('secrets')
  }
  const files = [...c.over, ...c.onto, ...writes(c)]
  const text = c.input || printed(c) || (c.from?.input ?? '') || printed(c.from) || (windows ? all : '')
  for (const f of files) {
    if (/\.(?:py|m?js|cjs|rb|pl)$/i.test(f) && CODE_DELETES.test(text)) out.push('deletes')
    const kind = /\.(?:(sh|bash|zsh|ksh|fish)|ps1|psm1|bat|cmd)$/i.exec(f)
    if (kind) out.push(...read(text, !kind[1]).flatMap((x) => follow(x, !kind[1]).flatMap((y) => commandRisks(y, !kind[1]))))
    if (STARTS_ON_ITS_OWN.test(f)) out.push('starts')
    if (f === '/proc/sysrq-trigger') out.push('stops')
  }

  // Code that comes from elsewhere, or that is put together on the way.
  if (runs(c) && c.from && !c.input && runsInput(c) && !printed(c.from)) out.push('loads')
  if (/^(?:powershell|pwsh)$/.test(c.name) && c.from && last(c.args)[0] === '-') out.push('loads')
  const inside = [...deep(c)]
  const makes = inside.some((x) => fetches(x) || DECODES.test(x.name))
  if ((runs(c) || /^(?:eval|source|\.)$/.test(c.name)) && makes) out.push('loads')
  if ((c.name === 'eval' && /\$(?!\()/.test(all)) || (c.as === '$()' && c.args.length && !windows)) out.push('loads')

  if (c.many && /^ch(?:mod|own|grp)$/.test(c.name)) out.push('opens')

  // Files that go out.
  const reads = inside.some((x) => READS.test(x.name) || x.reads.length > 0)
  const feeds = c.reads.length > 0 || (!!c.from && !printed(c.from) && !silent(c.from))
  if (/^(?:curl|wget|xh|https?)$/.test(c.name) && !LOCAL.test(all)) {
    // @- is what comes in.
    const body = /(?:^|\s)(?:-\w*d\s?|--(?:data[\w-]*|json)[\s=])@(-?)/.exec(all)
    if (reads || (body && (!body[1] || feeds)) || /(?:^|\s)(?:-\w*T(?:\s|$)|--upload-file)|(?:^|\s)(?:-\w*F\s?|--form\s)\S*=[@<]/.test(all)) out.push('sends')
  }
  if (
    /^(?:iwr|irm|invoke-webrequest|invoke-restmethod)$/.test(c.name) &&
    !LOCAL.test(all) &&
    (reads || /-infile\b|-form\b/i.test(all) || /-me\w*[\s:]+(?:post|put)\b(?=.*-body\b)|-body\b.*-me\w*[\s:]+(?:post|put)\b/i.test(all))
  )
    out.push('sends')
  if (/^(?:nc|ncat|netcat|socat|telnet|ssh)$/.test(c.name) && feeds) out.push('sends')
  if (c.over.some((f) => /^\/dev\/(?:tcp|udp)\//.test(f)) && !/^(?:|:|echo|printf)$/.test(c.name)) out.push('sends')
  if (/\.upload(?:file|string|data)$/.test(c.name)) out.push('sends')

  // Keys and passwords that would be shown.
  if (!KEEPS.has(c.name) && !files.length && [...c.args, ...c.reads].some((f) => SECRET.test(f))) out.push('secrets')
  if (/^(?:grep|egrep|findstr|select-string|sls)$/.test(c.name) && c.from && /^(?:env|printenv|set|export)$/.test(c.from.name) && /token|secret|passw|key|credential/i.test(all))
    out.push('secrets')
  return out
}

/** Whether something in `list` starts what an earlier part of it downloaded or unpacked. */
function startsDownload(list: Command[]): boolean {
  const got = new Set<string>()
  let unpacked = false
  const base = (file: string) => file.replace(/^.*[\\/]/, '').toLowerCase()
  for (const c of list) {
    const all = c.args.join(' ')
    const path = /[\\/]/.test(c.as) && !/^\/(?:usr|s?bin|opt|snap)\//.test(c.as)
    const files = [
      c.as,
      ...(runs(c) || /^(?:source|\.|powershell|pwsh|dpkg|apt|apt-get|dnf|yum|rpm|msiexec|installer|open|start|start-process|java|node)$/.test(c.name) ? c.args : []),
    ]
    if (files.some((f) => got.has(base(f)))) return true
    if (unpacked && (path || (SHELL.test(c.name) && /\.sh\b/.test(all)))) return true
    if (fetches(c)) {
      const named = /(?:^|\s)(?:-\w*o|-\w*O(?=\s+[^\s:]+(?:\s|$))|--output|--output-document|-outf\w*|-destination)[\s:=]+(\S+)/i.exec(all)?.[1]
      const url = c.args.find((a) => /^https?:/i.test(a))
      for (const f of [named, ...c.over, ...(named ? [] : [url?.replace(/[?#].*$/, '')])]) if (f && base(f)) got.add(base(f))
    }
    if (c.name === 'tee' && fed(c, fetches)) for (const f of c.args) got.add(base(f))
    if (/^(?:tar|unzip|7z|expand-archive|gunzip|bsdtar)$/.test(c.name) && (got.size || fed(c, fetches))) unpacked = true
    if (c.name === 'git' && /^clone\b/.test(fromSubcommand(c).join(' '))) unpacked = true
  }
  return false
}
// A long gap, a run of blank lines, or characters that show nothing or reverse the text.
const HIDDEN = /\S[ \t]{24,}[^\s#]|^[ \t]{60,}\S|\n{8,}|(?![\t\n\r])\p{Cc}|\p{Bidi_Control}|[\u200b\u2060-\u2064\ufeff]/mu

/** What to say about `cmd` before it runs, each risk once. */
export function risksOf(cmd: string, windows = false): string[] {
  const list = read(cmd, windows)
  const run = list.flatMap((c) => follow(c, windows))
  const found = new Set(run.flatMap((c) => commandRisks(c, windows)))
  if (startsDownload(run)) found.add('loads')
  // The key is often in a variable.
  if (/currentversion\\run/i.test(cmd) && run.some((c) => /^(?:(?:set|new)-item(?:property)?|sp|ni)$/.test(c.name) || (c.name === 'reg' && /^add\b/i.test(c.args.join(' ')))))
    found.add('starts')
  // A table in a file it writes may well have gaps.
  const shown = list.reduce((text, c) => (c.input ? text.replace(c.input, () => '') : text), cmd)
  if (HIDDEN.test(shown)) found.add('hidden')
  return (Object.keys(SAYS) as Risk[]).filter((r) => found.has(r)).map((r) => SAYS[r]())
}
