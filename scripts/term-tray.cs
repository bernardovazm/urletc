// The notification-area icon of the terminal agent on Windows (ARCHITECTURE section 5.8).
// scripts/term-win.mjs compiles it with Add-Type in a Windows PowerShell process of its own,
// started with -STA and the only one that references System.Windows.Forms and System.Drawing,
// so the PTY helper (scripts/term-win.cs) never loads WinForms. C# 5, ASCII only: Add-Type
// hands the file to the compiler without a byte order mark, and references only System,
// System.Windows.Forms and System.Drawing (no System.Core, so no LINQ).
//
// One message per line on standard input and output, UTF-8, fields separated by TAB.
// The agent sends message keys and values; this tray words them in the display language:
//   state <code> <name> <access 0|1> <link> <autostart 0|1> <devices>
//         <ask 0|1> <password as shown, or empty> <idle minutes, 0 for never>
//   notify opened <DEVICE> | changed <devices> <items> | idle <minutes> | wrongpw
//          | error <access|setting|autostart|room> <detail>
//   ask <DEVICE> <account> | unask <DEVICE> | join [bad | failed <detail>]
//   rename [bad] | show
// The tray answers ready, access, ask, password, idle, name, room, allow, autostart and quit.
// The tray has no window of its own: the state is in the menu, the tooltip and balloons. The
// Join, Rename and Show password windows and the approval dialogs only appear on request.
// End of input closes the tray, and the agent exits when the tray does. Closing a form's X
// hides it; a WM_CLOSE from another program (taskkill without /F) ends the tray.

using System;
using System.Collections.Generic;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

public static class UrletcTray
{
    static StreamWriter output;
    static NotifyIcon icon;
    static Form window;
    static TextBox roomBox;
    static Label error;
    static Form renameWindow;
    static TextBox nameBox;
    static Label nameError;
    static Form passwordWindow;
    static TextBox passwordBox;
    static Label passwordHeading;
    static ToolStripMenuItem header, accessItem, askItem, requirePassword, showPassword, newPassword;
    static ToolStripMenuItem idle15, idle60, idle240, idleNever, copyItem, autostart;
    static IconWindow iconWindow;
    static MethodInfo showMenu;
    static readonly Dictionary<string, AskForm> asks = new Dictionary<string, AskForm>();
    static readonly Text L = ChooseText();
    static string iconPath = "", code = "", name = "", link = "", password = "";
    static int idle;
    static bool access, ask, haveState, showPending, asking, exiting;

    const int WM_CLOSE = 0x0010, WM_SYSCOMMAND = 0x0112, SC_CLOSE = 0xF060;

    // A message box shown by the system on the active desktop, in front: this process starts
    // hidden, and a box of its own could stay behind other windows or never show.
    const MessageBoxOptions OnDesktop = MessageBoxOptions.DefaultDesktopOnly;

    // parseRoomInput's shapes in src/p2p/term-core.mjs: a #/shell/<code>[/<computer>] link, a
    // #/join/<code> link, or the code alone with any spaces and dashes. Anything else, a
    // persistent room's #/r/ link or an earlier version's #/shell/<room>/<name>/<password>
    // link included, is no room.
    static readonly Regex ShellLink = new Regex(@"(?:^|#|/)shell/([A-Za-z0-9]{1,32})(?:/[A-Za-z0-9-]{1,32})?/?(?:[?#]|$)");
    static readonly Regex JoinLink = new Regex(@"(?:^|#|/)join/([A-Za-z0-9-]{1,40})/?(?:[?#]|$)");
    static readonly Regex BareCode = new Regex(@"^[A-Za-z0-9 -]{1,40}$");
    static readonly Regex ValidName = new Regex(@"^[A-Za-z0-9-]{1,32}$");

    [DllImport("user32.dll")]
    static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")]
    static extern bool ShowWindow(IntPtr hwnd, int cmd);

    // Every text a person sees in this process lives here. The agent sends keys and data, never
    // finished sentences, so all three languages stay in one place.
    sealed class Text
    {
        public string Title, NoRoom, RoomHeader, TerminalAccess, AskBefore, Password;
        public string RequirePassword, ShowPassword, NewPassword, TurnOffIdle, After, Never;
        public string Rename, CopyLink, ChangeRoom, StartWithWindows, Quit;
        public string WordRoom, NoRoomTip, TipConnected, TipAccessOff;
        public string RoomStateOn, RoomStateOff, NoRoomState;
        public string NotifyOpened, NotifyChanged, NotifyIdle, NotifyWrongPw, NotifyError;
        public string ErrorSetting, ErrorRoom;
        public string AskPrompt, Allow, Deny, PasswordFor, Copy, Close;
        public string RenameTitle, RenameHelp, RenameButton, BadName;
        public string JoinTitle, JoinHelp, RoomBoxName, Cancel, JoinButton, NotARoom;
        public string NewPasswordConfirm, PasswordOffConfirm, CopyLinkFailed, CopyPasswordFailed;
        public string Minute, Minutes, Hour, Hours;
    }

    static Text ChooseText()
    {
        string lang = CultureInfo.CurrentUICulture.TwoLetterISOLanguageName.ToLowerInvariant();
        if (lang == "pt") return Portuguese();
        if (lang == "es") return Spanish();
        return English();
    }

    static Text English()
    {
        return new Text {
            Title = "urletc",
            NoRoom = "No room",
            RoomHeader = "Room {0} \u00b7 {1}",
            TerminalAccess = "Terminal access",
            AskBefore = "Ask before each connection",
            Password = "Password",
            RequirePassword = "Require a password",
            ShowPassword = "Show password\u2026",
            NewPassword = "New password\u2026",
            TurnOffIdle = "Turn off when idle",
            After = "After {0}",
            Never = "Never",
            Rename = "Rename\u2026",
            CopyLink = "Copy link",
            ChangeRoom = "Change room\u2026",
            StartWithWindows = "Start with Windows",
            Quit = "Quit",
            WordRoom = "room",
            NoRoomTip = "no room",
            TipConnected = "{0} connected",
            TipAccessOff = "terminal access off",
            RoomStateOn = "In room {0} as {1}. Terminal access is on.",
            RoomStateOff = "In room {0} as {1}. Terminal access is off. Turn it on from this icon.",
            NoRoomState = "No room yet. Choose Change room from this icon.",
            NotifyOpened = "Device {0} opened a terminal on this computer.",
            NotifyChanged = "Changed while {0} was connected: {1}",
            NotifyIdle = "Terminal access turned off after {0} unused.",
            NotifyWrongPw = "Several wrong passwords for this computer.",
            NotifyError = "{0} failed: {1}",
            ErrorSetting = "Setting",
            ErrorRoom = "Room",
            AskPrompt = "Device {0} wants to use this computer's terminal as {1}. Allow?",
            Allow = "Allow",
            Deny = "Deny",
            PasswordFor = "Password for {0}",
            Copy = "Copy",
            Close = "Close",
            RenameTitle = "Name this computer",
            RenameHelp = "Devices in the room see it by this name.",
            RenameButton = "Rename",
            BadName = "Use letters, digits and dashes, up to 32.",
            JoinTitle = "Join a room",
            JoinHelp = "Paste the room's link or type its code.",
            RoomBoxName = "Room link or code",
            Cancel = "Cancel",
            JoinButton = "Join",
            NotARoom = "That is not a room link or code.",
            NewPasswordConfirm = "A new password ends every terminal on this computer and the old one stops working. Continue?",
            PasswordOffConfirm = "Turn the password off? Anyone in the room can then ask to connect.",
            CopyLinkFailed = "The link was not copied: {0}",
            CopyPasswordFailed = "The password was not copied: {0}",
            Minute = "minute",
            Minutes = "minutes",
            Hour = "hour",
            Hours = "hours",
        };
    }

    static Text Portuguese()
    {
        return new Text {
            Title = "urletc",
            NoRoom = "Sem sala",
            RoomHeader = "Sala {0} \u00b7 {1}",
            TerminalAccess = "Acesso ao terminal",
            AskBefore = "Perguntar antes de cada conex\u00e3o",
            Password = "Senha",
            RequirePassword = "Exigir uma senha",
            ShowPassword = "Mostrar senha\u2026",
            NewPassword = "Nova senha\u2026",
            TurnOffIdle = "Desligar quando ocioso",
            After = "Depois de {0}",
            Never = "Nunca",
            Rename = "Renomear\u2026",
            CopyLink = "Copiar link",
            ChangeRoom = "Trocar de sala\u2026",
            StartWithWindows = "Iniciar com o Windows",
            Quit = "Sair",
            WordRoom = "sala",
            NoRoomTip = "sem sala",
            TipConnected = "{0} conectado(s)",
            TipAccessOff = "acesso ao terminal desligado",
            RoomStateOn = "Na sala {0} como {1}. O acesso ao terminal est\u00e1 ligado.",
            RoomStateOff = "Na sala {0} como {1}. O acesso ao terminal est\u00e1 desligado. Ligue pelo \u00edcone.",
            NoRoomState = "Ainda n\u00e3o h\u00e1 sala. Escolha Trocar de sala no \u00edcone.",
            NotifyOpened = "O dispositivo {0} abriu um terminal neste computador.",
            NotifyChanged = "Alterado enquanto {0} estava conectado: {1}",
            NotifyIdle = "O acesso ao terminal foi desligado depois de {0} sem uso.",
            NotifyWrongPw = "V\u00e1rias senhas erradas para este computador.",
            NotifyError = "{0} falhou: {1}",
            ErrorSetting = "Configura\u00e7\u00e3o",
            ErrorRoom = "Sala",
            AskPrompt = "O dispositivo {0} quer usar o terminal deste computador como {1}. Permitir?",
            Allow = "Permitir",
            Deny = "Negar",
            PasswordFor = "Senha de {0}",
            Copy = "Copiar",
            Close = "Fechar",
            RenameTitle = "Nome deste computador",
            RenameHelp = "Os dispositivos na sala veem este computador por esse nome.",
            RenameButton = "Renomear",
            BadName = "Use letras, d\u00edgitos e h\u00edfens, at\u00e9 32.",
            JoinTitle = "Entrar em uma sala",
            JoinHelp = "Cole o link da sala ou digite o c\u00f3digo.",
            RoomBoxName = "Link ou c\u00f3digo da sala",
            Cancel = "Cancelar",
            JoinButton = "Entrar",
            NotARoom = "Isso n\u00e3o \u00e9 um link ou c\u00f3digo de sala.",
            NewPasswordConfirm = "Uma nova senha encerra todos os terminais neste computador e a senha antiga deixa de funcionar. Continuar?",
            PasswordOffConfirm = "Desligar a senha? Qualquer pessoa na sala poder\u00e1 pedir para conectar.",
            CopyLinkFailed = "O link n\u00e3o foi copiado: {0}",
            CopyPasswordFailed = "A senha n\u00e3o foi copiada: {0}",
            Minute = "minuto",
            Minutes = "minutos",
            Hour = "hora",
            Hours = "horas",
        };
    }

    static Text Spanish()
    {
        return new Text {
            Title = "urletc",
            NoRoom = "Sin sala",
            RoomHeader = "Sala {0} \u00b7 {1}",
            TerminalAccess = "Acceso a la terminal",
            AskBefore = "Preguntar antes de cada conexi\u00f3n",
            Password = "Contrase\u00f1a",
            RequirePassword = "Exigir una contrase\u00f1a",
            ShowPassword = "Mostrar contrase\u00f1a\u2026",
            NewPassword = "Nueva contrase\u00f1a\u2026",
            TurnOffIdle = "Desactivar si est\u00e1 inactivo",
            After = "Despu\u00e9s de {0}",
            Never = "Nunca",
            Rename = "Cambiar nombre\u2026",
            CopyLink = "Copiar enlace",
            ChangeRoom = "Cambiar de sala\u2026",
            StartWithWindows = "Iniciar con Windows",
            Quit = "Salir",
            WordRoom = "sala",
            NoRoomTip = "sin sala",
            TipConnected = "{0} conectado(s)",
            TipAccessOff = "acceso a la terminal desactivado",
            RoomStateOn = "En la sala {0} como {1}. El acceso a la terminal est\u00e1 activado.",
            RoomStateOff = "En la sala {0} como {1}. El acceso a la terminal est\u00e1 desactivado. Act\u00edvalo desde este icono.",
            NoRoomState = "Todav\u00eda no hay sala. Elige Cambiar de sala en este icono.",
            NotifyOpened = "El dispositivo {0} abri\u00f3 una terminal en este equipo.",
            NotifyChanged = "Cambiado mientras {0} estaba conectado: {1}",
            NotifyIdle = "El acceso a la terminal se desactiv\u00f3 despu\u00e9s de {0} sin uso.",
            NotifyWrongPw = "Varias contrase\u00f1as incorrectas para este equipo.",
            NotifyError = "{0} fall\u00f3: {1}",
            ErrorSetting = "Configuraci\u00f3n",
            ErrorRoom = "Sala",
            AskPrompt = "El dispositivo {0} quiere usar la terminal de este equipo como {1}. \u00bfPermitir?",
            Allow = "Permitir",
            Deny = "Denegar",
            PasswordFor = "Contrase\u00f1a de {0}",
            Copy = "Copiar",
            Close = "Cerrar",
            RenameTitle = "Nombre de este equipo",
            RenameHelp = "Los dispositivos en la sala ven este equipo con ese nombre.",
            RenameButton = "Cambiar nombre",
            BadName = "Usa letras, d\u00edgitos y guiones, hasta 32.",
            JoinTitle = "Unirse a una sala",
            JoinHelp = "Pega el enlace de la sala o escribe el c\u00f3digo.",
            RoomBoxName = "Enlace o c\u00f3digo de la sala",
            Cancel = "Cancelar",
            JoinButton = "Unirse",
            NotARoom = "Eso no es un enlace ni un c\u00f3digo de sala.",
            NewPasswordConfirm = "Una nueva contrase\u00f1a cierra todas las terminales de este equipo y la anterior deja de funcionar. \u00bfContinuar?",
            PasswordOffConfirm = "\u00bfDesactivar la contrase\u00f1a? Cualquier persona en la sala podr\u00e1 pedir conexi\u00f3n.",
            CopyLinkFailed = "No se copi\u00f3 el enlace: {0}",
            CopyPasswordFailed = "No se copi\u00f3 la contrase\u00f1a: {0}",
            Minute = "minuto",
            Minutes = "minutos",
            Hour = "hora",
            Hours = "horas",
        };
    }

    public static int Run(string iconFile)
    {
        iconPath = iconFile;
        Application.EnableVisualStyles();
        // An exception ends the tray, and with it the agent, instead of waiting on a WinForms
        // error dialog.
        Application.SetUnhandledExceptionMode(UnhandledExceptionMode.ThrowException);
        output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
        output.NewLine = "\n";
        output.AutoFlush = true;

        BuildJoinWindow();
        // Lines from the agent are handled on this thread through the Join window, so its handle
        // has to exist before the window is first shown, which may be never.
        IntPtr handle = window.Handle;
        ContextMenuStrip menu = BuildMenu();

        icon = new NotifyIcon();
        icon.Icon = new Icon(iconPath, SystemInformation.SmallIconSize);
        icon.Text = L.Title;
        icon.ContextMenuStrip = menu;
        // NotifyIcon opens its menu on a right click only. Its private ShowContextMenu, which a
        // left click calls too, first brings the icon's window to the foreground; a menu shown
        // without that stays open after a click elsewhere.
        showMenu = typeof(NotifyIcon).GetMethod("ShowContextMenu", BindingFlags.Instance | BindingFlags.NonPublic, null, Type.EmptyTypes, null);
        icon.MouseClick += delegate (object sender, MouseEventArgs e) { if (e.Button == MouseButtons.Left) ShowMenu(); };
        icon.Visible = true;
        // taskkill without /F posts WM_CLOSE to every top-level window of the process, the icon's
        // hidden one too, whose DefWindowProc destroys it; NotifyIcon then deletes the icon and
        // never adds it back. NotifyIcon keeps that window in a private field.
        FieldInfo field = typeof(NotifyIcon).GetField("window", BindingFlags.Instance | BindingFlags.NonPublic);
        NativeWindow inner = field == null ? null : field.GetValue(icon) as NativeWindow;
        if (inner != null && inner.Handle != IntPtr.Zero)
        {
            iconWindow = new IconWindow();
            iconWindow.AssignHandle(inner.Handle);
        }

        Thread reader = new Thread(delegate ()
        {
            StreamReader input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
            try
            {
                string line;
                while ((line = input.ReadLine()) != null) Post(line.Split('\t'));
            }
            catch (IOException) { }
            Post(null);
        });
        reader.IsBackground = true;
        reader.Start();

        Say("ready");
        Application.Run();
        icon.Visible = false;
        if (iconWindow != null) iconWindow.ReleaseHandle();
        icon.Dispose();
        return 0;
    }

    // Every end of the tray goes through here; the agent exits when this process does.
    static void ExitTray()
    {
        if (exiting) return;
        exiting = true;
        Application.Exit();
    }

    // A form's X (WM_SYSCOMMAND SC_CLOSE: also Alt+F4, the system menu and UI Automation's
    // WindowPattern.Close) hides it. A bare WM_CLOSE comes from another program and ends the
    // tray. Form.CloseReason cannot tell the two apart: after a cancelled close it keeps
    // UserClosing, so a later WM_CLOSE from outside would read as the user's too.
    sealed class TrayWindow : Form
    {
        protected override void WndProc(ref Message m)
        {
            if (m.Msg == WM_SYSCOMMAND && (m.WParam.ToInt64() & 0xFFF0) == SC_CLOSE) Hide();
            else if (m.Msg == WM_CLOSE) ExitTray();
            else base.WndProc(ref m);
        }
    }

    // Subclasses the icon's window ahead of NotifyIcon: a WM_CLOSE to it ends the tray instead of
    // leaving it running with no icon.
    sealed class IconWindow : NativeWindow
    {
        protected override void WndProc(ref Message m)
        {
            if (m.Msg == WM_CLOSE) ExitTray();
            else base.WndProc(ref m);
        }
    }

    // The approval dialog for one device. A Form rather than a MessageBox so `unask` can close
    // it, and so the default focus can be kept off Allow.
    sealed class AskForm : Form
    {
        public readonly string Code;
        public bool Silent;
        Button deny;

        public AskForm(string code, string account)
        {
            Code = code;
            Text = L.Title;
            Icon = (Icon)SystemIcons.Warning.Clone();
            Font = SystemFonts.MessageBoxFont;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            AutoSize = true;
            AutoSizeMode = AutoSizeMode.GrowAndShrink;
            Padding = new Padding(12);
            TopMost = true;

            int em = Font.Height;
            TableLayoutPanel grid = NewGrid();
            grid.Controls.Add(Line(string.Format(L.AskPrompt, code, account), em));
            FlowLayoutPanel buttons = NewButtons();
            deny = AddButton(buttons, L.Deny, em, AnswerNo);
            AddButton(buttons, L.Allow, em, AnswerYes);
            deny.TabIndex = 0;
            grid.Controls.Add(buttons);
            Controls.Add(grid);
            AcceptButton = deny;
            CancelButton = deny;
            // Only a control already on the form can be made active: set before the Add, this
            // threw and ended the tray, and the agent with it, at the first device that asked.
            ActiveControl = deny;
            FormClosed += delegate (object sender, FormClosedEventArgs e)
            {
                if (!Silent && e.CloseReason != CloseReason.ApplicationExitCall)
                {
                    Silent = true;
                    Say("allow\t" + Code + "\t0");
                }
                asks.Remove(Code);
            };
        }

        public void FocusDeny()
        {
            deny.Focus();
        }

        void AnswerYes()
        {
            Answer(true);
        }

        void AnswerNo()
        {
            Answer(false);
        }

        void Answer(bool yes)
        {
            if (Silent) return;
            Silent = true;
            Say("allow\t" + Code + "\t" + (yes ? "1" : "0"));
            Close();
        }
    }

    static void Post(string[] fields)
    {
        try { window.BeginInvoke(new MethodInvoker(delegate { Handle(fields); })); }
        catch (InvalidOperationException) { /* the window is gone: the tray is closing */ }
    }

    static void Say(string line)
    {
        try { output.WriteLine(line); } catch (IOException) { /* the agent is gone; end of input follows */ }
    }

    static void Handle(string[] f)
    {
        if (f == null) ExitTray();
        else if (f[0] == "state" && f.Length >= 10) SetState(f);
        else if (f[0] == "notify" && f.Length >= 2) Notification(f);
        else if (f[0] == "ask" && f.Length >= 3) OpenAsk(f[1], f[2]);
        else if (f[0] == "unask" && f.Length >= 2) Unask(f[1]);
        else if (f[0] == "join") OpenJoin(JoinReason(f));
        else if (f[0] == "rename" && f.Length >= 2 && f[1] == "bad") OpenRename(L.BadName);
        else if (f[0] == "show")
        {
            // Without a state the tray cannot tell a room from none yet.
            if (haveState) ShowState();
            else showPending = true;
        }
    }

    static void SetState(string[] f)
    {
        code = f[1];
        name = f[2];
        access = f[3] == "1";
        link = f[4];
        autostart.Checked = f[5] == "1";
        string devices = f[6];
        ask = f[7] == "1";
        password = f[8];
        int minutes;
        idle = int.TryParse(f[9], NumberStyles.Integer, CultureInfo.InvariantCulture, out minutes) && minutes >= 0 ? minutes : 0;

        int connected = devices.Split(new char[] { ',' }, StringSplitOptions.RemoveEmptyEntries).Length;
        string room = code.ToUpperInvariant();
        header.Text = code.Length > 0 ? string.Format(L.RoomHeader, room, name) : L.NoRoom;
        accessItem.Checked = access;
        askItem.Checked = ask;
        requirePassword.Checked = password.Length > 0;
        showPassword.Enabled = password.Length > 0;
        newPassword.Enabled = password.Length > 0;
        CheckIdle();
        copyItem.Enabled = link.Length > 0;
        string tip = L.Title + " \u00b7 " + name;
        tip += code.Length == 0 ? " \u00b7 " + L.NoRoomTip : " \u00b7 " + L.WordRoom + " " + room + " \u00b7 " +
            (access ? string.Format(L.TipConnected, connected.ToString(CultureInfo.InvariantCulture)) : L.TipAccessOff);
        // NotifyIcon refuses a tooltip longer than 63 characters.
        icon.Text = tip.Length > 63 ? tip.Substring(0, 63) : tip;
        haveState = true;
        if (showPending)
        {
            showPending = false;
            ShowState();
        }
    }

    static void Notification(string[] f)
    {
        string text;
        if (f[1] == "opened" && f.Length >= 3) text = string.Format(L.NotifyOpened, f[2]);
        else if (f[1] == "changed" && f.Length >= 4) text = string.Format(L.NotifyChanged, f[2], f[3]);
        else if (f[1] == "idle" && f.Length >= 3)
        {
            int minutes;
            text = int.TryParse(f[2], NumberStyles.Integer, CultureInfo.InvariantCulture, out minutes)
                ? string.Format(L.NotifyIdle, IdlePhrase(minutes))
                : string.Format(L.NotifyIdle, f[2] + " " + L.Minutes);
        }
        else if (f[1] == "wrongpw") text = L.NotifyWrongPw;
        else if (f[1] == "error" && f.Length >= 4) text = string.Format(L.NotifyError, ErrorWhat(f[2]), f[3]);
        else return;
        Balloon(L.Title, text);
    }

    static string ErrorWhat(string key)
    {
        if (key == "access") return L.TerminalAccess;
        if (key == "autostart") return L.StartWithWindows;
        if (key == "room" || key == "join") return L.ErrorRoom;
        return L.ErrorSetting;
    }

    static string IdlePhrase(int minutes)
    {
        if (minutes >= 60 && minutes % 60 == 0)
        {
            int hours = minutes / 60;
            return hours.ToString(CultureInfo.InvariantCulture) + " " + (hours == 1 ? L.Hour : L.Hours);
        }
        return minutes.ToString(CultureInfo.InvariantCulture) + " " + (minutes == 1 ? L.Minute : L.Minutes);
    }

    static void ShowState()
    {
        if (code.Length == 0)
        {
            Balloon(L.Title, L.NoRoomState);
            return;
        }
        string room = code.ToUpperInvariant();
        Balloon(L.Title, access ? string.Format(L.RoomStateOn, room, name) : string.Format(L.RoomStateOff, room, name));
    }

    static void Balloon(string title, string text)
    {
        icon.ShowBalloonTip(10000, title.Length > 0 ? title : L.Title, text, ToolTipIcon.Info);
    }

    static void ShowMenu()
    {
        try
        {
            if (showMenu != null)
            {
                showMenu.Invoke(icon, null);
                return;
            }
        }
        catch (TargetInvocationException) { /* fall back to the state as a balloon */ }
        ShowState();
    }

    static ContextMenuStrip BuildMenu()
    {
        ContextMenuStrip menu = new ContextMenuStrip();
        header = new ToolStripMenuItem(L.NoRoom);
        header.Enabled = false;
        // Checked follows the agent's state lines only: turning access or the password on can end
        // in the administrator question or a refusal, and a No leaves the setting unchanged.
        accessItem = new ToolStripMenuItem(L.TerminalAccess, null, delegate { Say("access\t" + (accessItem.Checked ? "0" : "1")); });
        askItem = new ToolStripMenuItem(L.AskBefore, null, delegate { Say("ask\t" + (askItem.Checked ? "0" : "1")); });

        requirePassword = new ToolStripMenuItem(L.RequirePassword, null, delegate
        {
            if (password.Length > 0)
            {
                if (Confirm(L.PasswordOffConfirm)) Say("password\toff");
            }
            else Say("password\ton");
        });
        showPassword = new ToolStripMenuItem(L.ShowPassword, null, delegate { OpenPassword(); });
        newPassword = new ToolStripMenuItem(L.NewPassword, null, delegate
        {
            if (Confirm(L.NewPasswordConfirm)) Say("password\tnew");
        });
        ToolStripMenuItem passwords = new ToolStripMenuItem(L.Password);
        passwords.DropDown.Items.Add(requirePassword);
        passwords.DropDown.Items.Add(showPassword);
        passwords.DropDown.Items.Add(newPassword);

        idle15 = IdleItem(15);
        idle60 = IdleItem(60);
        idle240 = IdleItem(240);
        idleNever = IdleItem(0);
        ToolStripMenuItem idleMenu = new ToolStripMenuItem(L.TurnOffIdle);
        idleMenu.DropDown.Items.Add(idle15);
        idleMenu.DropDown.Items.Add(idle60);
        idleMenu.DropDown.Items.Add(idle240);
        idleMenu.DropDown.Items.Add(idleNever);
        CheckIdle();

        ToolStripMenuItem rename = new ToolStripMenuItem(L.Rename, null, delegate { OpenRename(""); });
        copyItem = new ToolStripMenuItem(L.CopyLink, null, delegate { CopySecret(link, L.CopyLinkFailed); });
        copyItem.Enabled = false;
        ToolStripMenuItem changeRoom = new ToolStripMenuItem(L.ChangeRoom, null, delegate { OpenJoin(""); });
        autostart = new ToolStripMenuItem(L.StartWithWindows, null, delegate { Say("autostart\t" + (autostart.Checked ? "0" : "1")); });
        ToolStripMenuItem quit = new ToolStripMenuItem(L.Quit, null, delegate { Say("quit"); ExitTray(); });
        menu.Items.AddRange(new ToolStripItem[] {
            header, new ToolStripSeparator(), accessItem, askItem, passwords, idleMenu,
            rename, copyItem, changeRoom, autostart, new ToolStripSeparator(), quit,
        });
        return menu;
    }

    static ToolStripMenuItem IdleItem(int minutes)
    {
        string text = minutes == 0 ? L.Never : string.Format(L.After, IdlePhrase(minutes));
        return new ToolStripMenuItem(text, null, delegate { Say("idle\t" + minutes.ToString(CultureInfo.InvariantCulture)); });
    }

    static void CheckIdle()
    {
        idle15.Checked = idle == 15;
        idle60.Checked = idle == 60;
        idle240.Checked = idle == 240;
        idleNever.Checked = idle == 0;
    }

    static bool Confirm(string text)
    {
        bool yes = false;
        asking = true;
        try
        {
            yes = MessageBox.Show(text, L.Title, MessageBoxButtons.YesNo, MessageBoxIcon.Question,
                MessageBoxDefaultButton.Button2, OnDesktop) == DialogResult.Yes;
        }
        finally { asking = false; }
        return yes;
    }

    static void OpenAsk(string code, string account)
    {
        if (asks.ContainsKey(code) || asks.Count >= 3) return;
        AskForm form = new AskForm(code, account);
        asks.Add(code, form);
        Reveal(form);
        form.FocusDeny();
    }

    static void Unask(string code)
    {
        AskForm form;
        if (!asks.TryGetValue(code, out form)) return;
        asks.Remove(code);
        form.Silent = true;
        form.Close();
    }

    // `why` is the agent's reason for refusing the room or name last sent: the entry stays, to
    // correct it. The reason is a key, never a sentence, so it is worded here.
    static string JoinReason(string[] f)
    {
        if (f.Length < 2) return "";
        if (f[1] == "bad") return L.NotARoom;
        if (f[1] == "failed") return f.Length >= 3 ? f[2] : "";
        return "";
    }

    static void Reveal(Form form)
    {
        form.Show();
        // Windows applies the hidden start (STARTUPINFO SW_HIDE) to the first window a process
        // shows; a second ShowWindow is obeyed.
        if (!IsWindowVisible(form.Handle)) ShowWindow(form.Handle, 5); // SW_SHOW
        form.Activate();
    }

    static void OpenJoin(string why)
    {
        if (why.Length > 0) SetError(why);
        else if (!window.Visible)
        {
            roomBox.Text = "";
            SetError("");
        }
        window.ActiveControl = roomBox;
        window.TopMost = true;
        Reveal(window);
        window.TopMost = false;
        roomBox.Focus();
        roomBox.SelectAll();
    }

    static void Join()
    {
        string c = RoomCode(roomBox.Text);
        if (c == null)
        {
            SetError(L.NotARoom);
            roomBox.Focus();
            roomBox.SelectAll();
            return;
        }
        window.Hide();
        Say("room\t" + c);
    }

    // The error under the box, and as the box's description, which a screen reader reads with it.
    static void SetError(string text)
    {
        error.Text = text;
        roomBox.AccessibleDescription = text.Length > 0 ? text : null;
    }

    // The code in what was pasted or typed, lowercase letters and digits, 8 to 32 of them, or
    // null. The agent checks it again with parseRoomInput; this keeps an obvious mistake in the
    // window that can say so.
    static string RoomCode(string input)
    {
        string s = (input ?? "").Trim();
        Match m = ShellLink.Match(s);
        if (!m.Success) m = JoinLink.Match(s);
        string raw = m.Success ? m.Groups[1].Value : BareCode.IsMatch(s) ? s : "";
        string c = Regex.Replace(raw.ToLowerInvariant(), "[^a-z0-9]", "");
        return c.Length >= 8 && c.Length <= 32 ? c : null;
    }

    static void OpenRename(string message)
    {
        if (renameWindow == null) BuildRenameWindow();
        if (message.Length > 0) SetNameError(message);
        else if (!renameWindow.Visible)
        {
            nameBox.Text = name;
            SetNameError("");
        }
        renameWindow.ActiveControl = nameBox;
        Reveal(renameWindow);
        nameBox.Focus();
        nameBox.SelectAll();
    }

    static void Rename()
    {
        string text = (nameBox.Text ?? "").Trim();
        if (!ValidName.IsMatch(text))
        {
            SetNameError(L.BadName);
            nameBox.Focus();
            nameBox.SelectAll();
            return;
        }
        renameWindow.Hide();
        Say("name\t" + text);
    }

    static void SetNameError(string text)
    {
        nameError.Text = text;
        nameBox.AccessibleDescription = text.Length > 0 ? text : null;
    }

    static void OpenPassword()
    {
        if (passwordWindow == null) BuildPasswordWindow();
        passwordHeading.Text = string.Format(L.PasswordFor, name);
        passwordBox.Text = password;
        passwordBox.SelectionStart = 0;
        passwordWindow.ActiveControl = passwordBox;
        Reveal(passwordWindow);
        passwordBox.Focus();
    }

    // Both the link and the password hold access to this terminal: kept out of clipboard history
    // and the cloud clipboard.
    static void CopySecret(string text, string failure)
    {
        if (text.Length == 0 || asking) return;
        DataObject data = new DataObject();
        data.SetData(DataFormats.UnicodeText, text);
        data.SetData("CanIncludeInClipboardHistory", new MemoryStream(BitConverter.GetBytes(0)));
        data.SetData("CanUploadToCloudClipboard", new MemoryStream(BitConverter.GetBytes(0)));
        try
        {
            Clipboard.SetDataObject(data, true, 5, 100);
        }
        catch (Exception e)
        {
            // An answer to a click, so a box rather than a balloon that Do Not Disturb holds back.
            asking = true;
            try
            {
                MessageBox.Show(string.Format(failure, e.Message), L.Title, MessageBoxButtons.OK, MessageBoxIcon.Warning,
                    MessageBoxDefaultButton.Button1, OnDesktop);
            }
            finally { asking = false; }
        }
    }

    static Form NewSmallWindow()
    {
        Form form = new TrayWindow();
        form.Text = L.Title;
        form.Icon = new Icon(iconPath);
        form.Font = SystemFonts.MessageBoxFont;
        form.FormBorderStyle = FormBorderStyle.FixedDialog;
        form.MaximizeBox = false;
        form.MinimizeBox = false;
        form.StartPosition = FormStartPosition.CenterScreen;
        form.AutoSize = true;
        form.AutoSizeMode = AutoSizeMode.GrowAndShrink;
        form.Padding = new Padding(12);
        // TrayWindow keeps WM_CLOSE from the form, so only ExitTray and the end of the Windows
        // session close it; the session's end has to end the tray too.
        form.FormClosed += delegate (object sender, FormClosedEventArgs e)
        {
            if (e.CloseReason != CloseReason.ApplicationExitCall) ExitTray();
        };
        return form;
    }

    static TableLayoutPanel NewGrid()
    {
        TableLayoutPanel grid = new TableLayoutPanel();
        grid.AutoSize = true;
        grid.AutoSizeMode = AutoSizeMode.GrowAndShrink;
        grid.ColumnCount = 1;
        return grid;
    }

    static FlowLayoutPanel NewButtons()
    {
        FlowLayoutPanel buttons = new FlowLayoutPanel();
        buttons.AutoSize = true;
        buttons.AutoSizeMode = AutoSizeMode.GrowAndShrink;
        buttons.FlowDirection = FlowDirection.RightToLeft;
        buttons.Anchor = AnchorStyles.Right;
        buttons.Margin = new Padding(0, 6, 0, 0);
        return buttons;
    }

    static Font Heading(Font font)
    {
        return new Font(font.FontFamily, font.SizeInPoints * 1.2f, FontStyle.Bold, GraphicsUnit.Point);
    }

    static void BuildJoinWindow()
    {
        window = NewSmallWindow();
        // Widths in lines of the message font, which follows the display's scale.
        int em = window.Font.Height;
        TableLayoutPanel grid = NewGrid();

        Label heading = Line(L.JoinTitle, em);
        heading.Font = Heading(window.Font);
        grid.Controls.Add(heading);
        grid.Controls.Add(Line(L.JoinHelp, em));

        roomBox = new TextBox();
        roomBox.Width = em * 20;
        roomBox.MaxLength = 2048;
        roomBox.Margin = new Padding(3, 6, 3, 3);
        roomBox.AccessibleName = L.RoomBoxName;
        roomBox.TextChanged += delegate { SetError(""); };
        grid.Controls.Add(roomBox);

        // Empty but laid out, so the window keeps its size when the error shows.
        error = Line("", em);
        if (!SystemInformation.HighContrast) error.ForeColor = Color.FromArgb(0xC4, 0x2B, 0x1C);
        grid.Controls.Add(error);

        FlowLayoutPanel buttons = NewButtons();
        Button cancel = AddButton(buttons, L.Cancel, em, delegate { window.Hide(); });
        Button join = AddButton(buttons, L.JoinButton, em, Join);
        join.TabIndex = 0;
        cancel.TabIndex = 1;
        grid.Controls.Add(buttons);

        window.AcceptButton = join;
        window.CancelButton = cancel;
        window.Controls.Add(grid);
    }

    static void BuildRenameWindow()
    {
        renameWindow = NewSmallWindow();
        int em = renameWindow.Font.Height;
        TableLayoutPanel grid = NewGrid();

        Label heading = Line(L.RenameTitle, em);
        heading.Font = Heading(renameWindow.Font);
        grid.Controls.Add(heading);
        grid.Controls.Add(Line(L.RenameHelp, em));

        nameBox = new TextBox();
        nameBox.Width = em * 20;
        nameBox.MaxLength = 2048;
        nameBox.Margin = new Padding(3, 6, 3, 3);
        nameBox.AccessibleName = L.RenameTitle;
        nameBox.TextChanged += delegate { SetNameError(""); };
        grid.Controls.Add(nameBox);

        nameError = Line("", em);
        if (!SystemInformation.HighContrast) nameError.ForeColor = Color.FromArgb(0xC4, 0x2B, 0x1C);
        grid.Controls.Add(nameError);

        FlowLayoutPanel buttons = NewButtons();
        Button cancel = AddButton(buttons, L.Cancel, em, delegate { renameWindow.Hide(); });
        Button rename = AddButton(buttons, L.RenameButton, em, Rename);
        rename.TabIndex = 0;
        cancel.TabIndex = 1;
        grid.Controls.Add(buttons);

        renameWindow.AcceptButton = rename;
        renameWindow.CancelButton = cancel;
        renameWindow.Controls.Add(grid);
    }

    static void BuildPasswordWindow()
    {
        passwordWindow = NewSmallWindow();
        int em = passwordWindow.Font.Height;
        TableLayoutPanel grid = NewGrid();

        passwordHeading = Line("", em);
        passwordHeading.Font = Heading(passwordWindow.Font);
        grid.Controls.Add(passwordHeading);

        passwordBox = new TextBox();
        passwordBox.ReadOnly = true;
        passwordBox.Font = new Font("Consolas", 16, GraphicsUnit.Point);
        passwordBox.Width = em * 20;
        passwordBox.Margin = new Padding(3, 6, 3, 3);
        passwordBox.AccessibleName = L.Password;
        grid.Controls.Add(passwordBox);

        FlowLayoutPanel buttons = NewButtons();
        Button close = AddButton(buttons, L.Close, em, delegate { passwordWindow.Hide(); });
        Button copy = AddButton(buttons, L.Copy, em, delegate { CopySecret(password, L.CopyPasswordFailed); });
        copy.TabIndex = 0;
        close.TabIndex = 1;
        grid.Controls.Add(buttons);

        passwordWindow.AcceptButton = copy;
        passwordWindow.CancelButton = close;
        passwordWindow.Controls.Add(grid);
    }

    static Label Line(string text, int em)
    {
        Label l = new Label();
        l.AutoSize = true;
        l.MaximumSize = new Size(em * 26, 0);
        l.Margin = new Padding(3, 3, 3, 3);
        l.Text = text;
        return l;
    }

    static Button AddButton(FlowLayoutPanel panel, string text, int em, MethodInvoker click)
    {
        Button b = new Button();
        b.AutoSize = true;
        b.MinimumSize = new Size(em * 5, 0);
        b.Text = text;
        b.Click += delegate { click(); };
        panel.Controls.Add(b);
        return b;
    }
}
