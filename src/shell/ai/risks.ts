import { t } from '../../core/i18n'

// Patterns worth a second look before running: each names what the command would do. A hint for
// the reader, not a filter: a command can always be written so that none matches.
const RISKS: Array<[RegExp, () => string]> = [
  // A long gap, a run of blank lines, or characters that show nothing or reverse the text.
  [/[ \t]{24,}\S|\n{8,}|(?![\t\n\r])\p{Cc}|\p{Bidi_Control}|[\u200b\u2060-\u2064\ufeff]/u, () => t('Part of it is easy to miss: it has long gaps or invisible characters.')],
  [
    /\|\s*(?:sudo\s+)?(?:\/\S*\/)?(?:(?:ba|z|da|k|fi)?sh|python[\d.]*|perl|ruby|node|php)\b|\b(?:ba|z)?sh\s+(?:-c\s+["']?\$\(|<\()|\b(?:source|\.)\s+<\(|\biex\b|Invoke-Expression|\beval\b|\bbase64\b[^\n|]*\s(?:-d|-D|--decode)|FromBase64String|\s-e(?:c|nc|ncodedcommand)?\s+[\w+/=]{24,}|Download(?:String|File)\(|\b(?:mshta|rundll32|regsvr32|bitsadmin)\b|\bcertutil\b[^\n]*-(?:urlcache|decode)|\bchmod\s+\S*\+\S*x|\bmsiexec\b/i,
    () => t('It runs code it downloads or builds.'),
  ],
  [/\bsudo\b|\bdoas\b|\bsu\s+-|\bpkexec\b|\brunas\b|-Verb\s+RunAs/i, () => t('It asks for administrator rights.')],
  [
    /\brm\s|\brmdir\b|\brd\s+\/s|(?:^|[;&|({]|\/c)\s*(?:del|erase|ri)\s|\bfind\b[^\n]*\s-delete\b|Remove-Item|Clear-(?:Content|Disk|RecycleBin)|Format-Volume|\bdiskpart\b|\btruncate\b|\bdd\b[^\n]*\bof=|\bmkfs|\bwipefs\b|\bformat\s+[a-z]:|\bshred\b|\bgit\s+(?:clean\s+-|reset\s+--hard)|\b(?:system|volume|image|container)\s+prune\b|\bdrop\s+(?:table|database)\b|\bvssadmin\b[^\n]*delete/im,
    () => t('It deletes or overwrites files.'),
  ],
  [/\b(?:chmod|chown)\s+(?:-\S+\s+)*(?:-\w*R|--recursive)|\btakeown\b|\bicacls\b[^\n]*\/(?:grant|reset|setowner)/, () => t('It changes permissions of many files.')],
  [
    /\.ssh\b|authorized_keys|\bcrontab\b|systemctl\s+(?:--user\s+)?enable|\blaunchctl\s+(?:load|bootstrap|enable)|\.(?:bash|zsh)rc\b|\.(?:bash_|z)?profile\b|CurrentVersion\\Run|\\Startup\\|\bschtasks\b[^\n]*\/create|Register-ScheduledTask|New-Service|\bsc(?:\.exe)?\s+create|\b(?:useradd|adduser|usermod|visudo)\b|\bsudoers\b|\bnet\s+(?:user|localgroup)\s+\S+\s+\S|New-LocalUser|Add-LocalGroupMember/i,
    () => t('It changes what starts on its own or who can log in.'),
  ],
  [
    /(?:Set|Add)-MpPreference|\bnetsh\s+(?:advfirewall|firewall)|Set-NetFirewall|\bufw\s+(?:disable|allow)|\bsetenforce\s+0|Set-ExecutionPolicy|-ExecutionPolicy\s+Bypass/i,
    () => t("It turns off one of the computer's protections."),
  ],
  [
    /\bcurl\b[^\n]*(?:\s-d\s*@|--data[\w-]*[\s=]+@|--json\s+@|\s-T\s|--upload-file|\s-F\s|--form\b)|\b(?:curl|wget|iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b[^\n]*(?:\$\(|--post-(?:file|data)|-Method\s+["']?(?:Post|Put)|-InFile\b)|\|\s*(?:curl|nc|ncat|socat)\b|\b(?:scp|sftp|ftp|rclone)\b|\brsync\b[^\n]*\s\S+:|\b(?:nc|ncat)\s|\/dev\/(?:tcp|udp)\/|Upload(?:File|String)\(|Send-MailMessage/i,
    () => t('It sends files somewhere else.'),
  ],
  [
    /\.gnupg|\.env\b|id_(?:rsa|ed25519|ecdsa)|\.aws[\\/]credentials|\.kube[\\/]config|\.docker[\\/]config|\.(?:netrc|npmrc|pypirc|git-credentials)\b|\/etc\/shadow|\bLogin Data\b|cookies\.sqlite|logins\.json|key4\.db|\bcmdkey\b|\bvaultcmd\b|key=clear|\breg\s+save\b|\bsecurity\s+find-/i,
    () => t('It reads keys or secrets.'),
  ],
  [/\b(?:shutdown|reboot|poweroff|halt|logoff)\b|Restart-Computer|Stop-Computer/i, () => t('It restarts or shuts down the computer.')],
]
/** What to say about `cmd` before it runs, each risk once. A line continued with a backslash
 *  reads as one. */
export const risksOf = (cmd: string): string[] => RISKS.filter(([re]) => re.test(cmd.replace(/\\\n[ \t]*/g, ''))).map(([, say]) => say())
