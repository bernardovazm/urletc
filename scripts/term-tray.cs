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
//         <ask forced by a short room code 0|1> <answers the AI chat 0|1, or empty> <room link>
//         <the device with the mouse and keyboard, or empty> <screen control 0|1, or empty>
//         <terminal as administrator 0|1|wait|always, or empty>
//   details <open 0|1> <agent id> <relays open> <relays> <local IPv4> <public address seen 0|1>
//           <local addresses shared 0|1> <connections tried> <connected> <failed>
//           <last failure HH:MM, or empty> <devices waiting for an answer> <version>
//   notify opened <DEVICE> | control <DEVICE> | changed <devices> <items> | idle <minutes> | wrongpw | refused
//          | error <access|control|admin|setting|autostart|room> <detail>
//   ask <DEVICE> <account> <terminal|control|sound|ai: what a yes would let it use>
//   unask <DEVICE> | join [bad | failed <detail>] | rename [bad] | show
//   elevate <program> <arguments>: has Windows start it as administrator
// The tray answers ready, access, control, admin, elevated, ask, password, idle, name, room,
// allow <DEVICE> <1|0> <what was asked>,
// autostart, details (asking for one, 1 to open the window), stop-control and quit. The state is in the menu, the tooltip, the
// icon's badge and balloons; the Details, Join, Rename and Show password windows and the approval dialogs only
// appear on request. Its process takes an AppUserModelID of its own, so the taskbar shows these
// windows with the urletc icon rather than as Windows PowerShell.
// End of input closes the tray, and the agent exits when the tray does. Closing a form's X
// hides it; a WM_CLOSE from another program (taskkill without /F) ends the tray.

using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Drawing.Text;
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
    static Form detailsWindow;
    static Label[] detailValues;
    static Label detailsHint;
    static System.Windows.Forms.Timer detailsTimer;
    static TextBox passwordBox;
    static Label passwordHeading;
    static ToolStripMenuItem header, stopControl, openRoom, answerAi, accessItem, adminItem, controlItem, askItem, requirePassword, showPassword, newPassword;
    static ToolStripMenuItem idle15, idle60, idle240, idleNever, copyItem, autostart;
    static IconWindow iconWindow;
    static MethodInfo showMenu;
    static readonly Dictionary<string, AskForm> asks = new Dictionary<string, AskForm>();
    static readonly Text L = ChooseText();
    static string iconPath = "", code = "", name = "", link = "", roomLink = "", password = "", devices = "";
    static string agentId = "", relaysOpen = "", relaysAll = "", localAddress = "", lastFailed = "", waiting = "", version = "", admin = "";
    static int idle, tried, connected, failed;
    static bool access, control, ask, askForced, haveState, haveDetails, showPending, asking, exiting, publicSeen, lanShared;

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
    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    static extern int SetCurrentProcessExplicitAppUserModelID(string appId);
    [DllImport("user32.dll")]
    static extern bool DestroyIcon(IntPtr hicon);

    // The icon drawn for the current state, and the handle behind it, freed once replaced.
    static Icon drawnIcon;
    static IntPtr drawnHandle = IntPtr.Zero;
    static string drawnFor = "";
    [DllImport("user32.dll")]
    static extern bool ShowWindow(IntPtr hwnd, int cmd);

    // INPUT_MESSAGE_SOURCE (winuser.h): the device and origin of the input message being handled.
    [StructLayout(LayoutKind.Sequential)]
    struct InputSource { public int Device; public int Origin; }
    [DllImport("user32.dll")]
    static extern bool GetCurrentInputMessageSource(out InputSource source);
    [DllImport("user32.dll")]
    static extern uint InSendMessageEx(IntPtr reserved);
    [DllImport("user32.dll")]
    static extern IntPtr GetMessageExtraInfo();
    const int IMO_INJECTED = 2;
    // What the screen control of scripts/term-win.cs puts in dwExtraInfo of the input it sends.
    static readonly IntPtr ControlMark = (IntPtr)0x75726C65;

    // Whether the click or key being handled came as input: from a mouse, keyboard, pen or touch of
    // this computer, or from a program that sends the input of a person elsewhere, as a remote desktop
    // program does with SendInput. BM_CLICK, WM_COMMAND, a posted mouse message and the default action
    // of UI Automation or MSAA carry no input, and a message another thread sent is handled inside
    // GetMessage rather than as the input being read: those count for nothing. Nor does urletc's own
    // screen control, which marks what it sends and keeps off the tray's windows besides
    // (Control.OwnWindow). A program of this account that sends input of its own is not told apart
    // from a remote desktop; it could as well edit agent.json.
    static bool ByHand()
    {
        if (InSendMessageEx(IntPtr.Zero) != 0) return false;
        InputSource source;
        try
        {
            if (!GetCurrentInputMessageSource(out source)) return false;
        }
        catch (EntryPointNotFoundException) { return false; }
        if (source.Device == 0 || source.Origin == 0) return false;
        return source.Origin != IMO_INJECTED || GetMessageExtraInfo() != ControlMark;
    }

    // What was pressed with no input behind it, for the agent's audit log.
    static void NotByHand(string what)
    {
        Say("not-by-hand\t" + what);
    }

    // The class Text and a function per language, from scripts/term-texts.mjs: startTray in
    // scripts/term-win.mjs puts them in place of the next line before this file is compiled.
    //TEXTS

    static Text ChooseText()
    {
        string lang = CultureInfo.CurrentUICulture.TwoLetterISOLanguageName.ToLowerInvariant();
        if (lang == "pt") return Text_pt();
        if (lang == "es") return Text_es();
        return Text_en();
    }

    public static int Run(string iconFile)
    {
        iconPath = iconFile;
        // Before any window: the taskbar groups this process's windows under this id and shows
        // them with their own icon instead of powershell.exe's.
        try { SetCurrentProcessExplicitAppUserModelID("urletc.terminal"); }
        catch (EntryPointNotFoundException) { }
        catch (DllNotFoundException) { }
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
        UpdateIcon();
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
    // it, and so the default focus can be kept off Allow. It opens over whatever is being clicked
    // or typed, so it takes no keys until it is clicked, and Allow counts down before it takes a
    // click (ALLOW_AFTER_MS in scripts/term-asks.mjs, which refuses a yes sooner than that too).
    sealed class AskForm : Form
    {
        public readonly string Code;
        public bool Silent;
        const int WaitSeconds = 3;
        readonly string what;
        Button deny;

        // On top of every window, and not made the active one: keys being typed stay where they go.
        protected override bool ShowWithoutActivation
        {
            get { return true; }
        }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams p = base.CreateParams;
                p.ExStyle |= 0x8; // WS_EX_TOPMOST
                return p;
            }
        }

        public AskForm(string code, string account, string kind)
        {
            Code = code;
            what = kind == "ai" || kind == "control" || kind == "sound" ? kind : "terminal";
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

            int em = Font.Height;
            TableLayoutPanel grid = NewGrid();
            if (what == "terminal" && AsAdmin()) account += " (" + L.Administrator + ")";
            string prompt = what == "ai" ? L.AskAiPrompt : what == "control" ? L.AskHandsPrompt : what == "sound" ? L.AskSoundPrompt : L.AskPrompt;
            grid.Controls.Add(Line(string.Format(prompt, code, account), em));
            FlowLayoutPanel buttons = NewButtons();
            deny = AddButton(buttons, L.Deny, em, AnswerNo);
            Button allow = AddButton(buttons, string.Format(L.AllowIn, WaitSeconds), em, AnswerYes);
            allow.Enabled = false;
            // As wide as its countdown, so the buttons stay where they are while it runs.
            allow.MinimumSize = new Size(Math.Max(em * 5, allow.PreferredSize.Width), 0);
            int left = WaitSeconds;
            System.Windows.Forms.Timer settle = new System.Windows.Forms.Timer();
            settle.Interval = 1000;
            settle.Tick += delegate
            {
                left--;
                if (left > 0)
                {
                    allow.Text = string.Format(L.AllowIn, left);
                    return;
                }
                settle.Stop();
                allow.Text = L.Allow;
                allow.Enabled = true;
            };
            Shown += delegate { settle.Start(); };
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
                settle.Dispose();
                if (!Silent && e.CloseReason != CloseReason.ApplicationExitCall)
                {
                    Silent = true;
                    Say("allow\t" + Code + "\t0");
                }
                asks.Remove(Code);
                UpdateIcon();
            };
        }

        bool refused;

        // Allow takes a press that came as input (ByHand): from another program's message, or from
        // urletc's screen control, it does nothing and the question stays. The first such press is
        // written down.
        void AnswerYes()
        {
            if (!ByHand())
            {
                if (!refused) NotByHand(Code);
                refused = true;
                return;
            }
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
            // With what was asked: a yes to the AI chat is none to the terminal.
            Say("allow\t" + Code + "\t" + (yes ? "1" : "0") + "\t" + what);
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
        else if (f[0] == "details" && f.Length >= 13) SetDetails(f);
        else if (f[0] == "notify" && f.Length >= 2) Notification(f);
        else if (f[0] == "ask" && f.Length >= 3) OpenAsk(f[1], f[2], f.Length > 3 ? f[3] : "");
        else if (f[0] == "unask" && f.Length >= 2) Unask(f[1]);
        else if (f[0] == "elevate" && f.Length >= 3) Elevate(f[1], f[2]);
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
        devices = f[6];
        ask = f[7] == "1";
        askForced = f.Length >= 11 && f[10] == "1";
        // Empty: this computer has no browser to ask a chat site in.
        string answers = f.Length >= 12 ? f[11] : "";
        answerAi.Visible = answers.Length > 0;
        answerAi.Checked = answers == "1";
        roomLink = f.Length >= 13 ? f[12] : "";
        openRoom.Enabled = roomLink.Length > 0;
        string controller = f.Length >= 14 ? f[13] : "";
        stopControl.Visible = controller.Length > 0;
        stopControl.Text = string.Format(L.StopControl, controller);
        control = f.Length >= 15 && f[14] == "1";
        admin = f.Length >= 16 ? f[15] : "";
        password = f[8];
        int minutes;
        idle = int.TryParse(f[9], NumberStyles.Integer, CultureInfo.InvariantCulture, out minutes) && minutes >= 0 ? minutes : 0;

        int connected = devices.Split(new char[] { ',' }, StringSplitOptions.RemoveEmptyEntries).Length;
        string room = code.ToUpperInvariant();
        header.Text = code.Length > 0 ? string.Format(L.RoomHeader, room, name) : L.NoRoom;
        accessItem.Checked = access;
        adminItem.Visible = admin.Length > 0;
        adminItem.Checked = AsAdmin();
        adminItem.Enabled = access && (admin == "0" || admin == "1");
        controlItem.Checked = control;
        askItem.Checked = ask;
        // On by itself in a room with a short code; the item says why, and turns it off there.
        askItem.Text = askForced ? L.AskForcedItem : L.AskBefore;
        requirePassword.Checked = password.Length > 0;
        showPassword.Enabled = password.Length > 0;
        newPassword.Enabled = password.Length > 0;
        CheckIdle();
        copyItem.Enabled = link.Length > 0;
        string tip = L.Title + " \u00b7 " + name;
        tip += code.Length == 0 ? " \u00b7 " + L.NoRoomTip : " \u00b7 " + L.WordRoom + " " + room + " \u00b7 " +
            (access || control ? string.Format(L.TipConnected, connected.ToString(CultureInfo.InvariantCulture)) : L.TipAccessOff);
        // NotifyIcon refuses a tooltip longer than 63 characters.
        icon.Text = tip.Length > 63 ? tip.Substring(0, 63) : tip;
        haveState = true;
        UpdateIcon();
        FillDetails();
        // An open password window follows a new password and goes with one turned off.
        if (passwordWindow != null && passwordWindow.Visible)
        {
            if (password.Length == 0) passwordWindow.Hide();
            else if (passwordBox.Text != password) passwordBox.Text = password;
        }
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
        else if (f[1] == "control" && f.Length >= 3) text = string.Format(L.NotifyControl, f[2]);
        else if (f[1] == "changed" && f.Length >= 4) text = string.Format(L.NotifyChanged, f[2], Points(f[3]));
        else if (f[1] == "idle" && f.Length >= 3)
        {
            int minutes;
            text = int.TryParse(f[2], NumberStyles.Integer, CultureInfo.InvariantCulture, out minutes)
                ? string.Format(L.NotifyIdle, IdlePhrase(minutes))
                : string.Format(L.NotifyIdle, f[2] + " " + L.Minutes);
        }
        else if (f[1] == "wrongpw") text = L.NotifyWrongPw;
        else if (f[1] == "refused") text = L.NotifyRefused;
        else if (f[1] == "error" && f.Length >= 4) text = string.Format(L.NotifyError, ErrorWhat(f[2]), Reason(f[3]));
        else return;
        Balloon(L.Title, text);
    }

    // The persistence points that changed, separated by U+001F, worded in the tray's language:
    // the agent's labels are English, apart from registry paths and file names. One that ends in
    // U+001E could be read before and no longer.
    static string Points(string items)
    {
        string[] parts = items.Split('\u001f');
        for (int i = 0; i < parts.Length; i++)
        {
            string p = parts[i].TrimEnd('\u001e');
            bool lost = p.Length < parts[i].Length;
            if (p.EndsWith(" (Start with Windows)", StringComparison.Ordinal)) p = L.StartWithWindows;
            else if (p == "scheduled tasks") p = L.PointTasks;
            else if (p == "this program") p = L.PointProgram;
            else if (p.StartsWith("Startup folder", StringComparison.Ordinal)) p = L.PointStartup + p.Substring("Startup folder".Length);
            else if (p.StartsWith("PowerShell profiles", StringComparison.Ordinal)) p = L.PointProfiles + p.Substring("PowerShell profiles".Length);
            parts[i] = lost ? string.Format(L.PointLost, p) : p;
        }
        return string.Join(", ", parts);
    }

    // What the agent says went wrong, worded here for the reasons a person can meet; the rest,
    // system errors mostly, stay as they come.
    static string Reason(string s)
    {
        string known = null;
        if (s.StartsWith("Terminal access stays off", StringComparison.Ordinal) || s.StartsWith("Screen control stays off", StringComparison.Ordinal)) known = L.StaysOff;
        else if (s.StartsWith("Terminal access is off, but", StringComparison.Ordinal) || s.StartsWith("Screen control is off, but", StringComparison.Ordinal)) known = L.OffNotSaved;
        return known ?? s;
    }

    static string ErrorWhat(string key)
    {
        if (key == "access") return L.TerminalAccess;
        if (key == "control") return L.ScreenControl;
        if (key == "admin") return L.TerminalAdmin;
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
        Balloon(L.Title, string.Format(access ? L.RoomStateOn : control ? L.RoomStateControl : L.RoomStateOff, room, name));
    }

    static void Balloon(string title, string text)
    {
        icon.ShowBalloonTip(10000, title.Length > 0 ? title : L.Title, text, ToolTipIcon.Info);
    }

    // The icon says the state at a glance, as the tooltip does on hover: an amber badge with
    // "!" while a device waits for an answer, a green one with the number of devices
    // connected (9+ past nine), and the picture greyed while terminal access and screen control are off.
    static void UpdateIcon()
    {
        if (icon == null) return;
        int connected = devices.Split(new char[] { ',' }, StringSplitOptions.RemoveEmptyEntries).Length;
        bool waitingNow = asks.Count > 0;
        bool dim = haveState && !access && !control;
        string key = (waitingNow ? "w" : "") + (dim ? "d" : "") + connected.ToString(CultureInfo.InvariantCulture);
        if (key == drawnFor) return;
        Size size = SystemInformation.SmallIconSize;
        int w = size.Width, h = size.Height;
        IntPtr handle;
        using (Bitmap bmp = new Bitmap(w, h, PixelFormat.Format32bppArgb))
        {
            using (Graphics g = Graphics.FromImage(bmp))
            {
                Bitmap art = IconPicture(w);
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                if (dim)
                {
                    ColorMatrix grey = new ColorMatrix(new float[][] {
                        new float[] { 0.3f, 0.3f, 0.3f, 0, 0 },
                        new float[] { 0.59f, 0.59f, 0.59f, 0, 0 },
                        new float[] { 0.11f, 0.11f, 0.11f, 0, 0 },
                        new float[] { 0, 0, 0, 0.6f, 0 },
                        new float[] { 0, 0, 0, 0, 1 },
                    });
                    using (ImageAttributes attributes = new ImageAttributes())
                    {
                        attributes.SetColorMatrix(grey);
                        g.DrawImage(art, new Rectangle(0, 0, w, h), 0, 0, art.Width, art.Height, GraphicsUnit.Pixel, attributes);
                    }
                }
                else g.DrawImage(art, new Rectangle(0, 0, w, h));
                if (waitingNow || (connected > 0 && !dim))
                {
                    int d = Math.Max(9, (w * 5 + 4) / 8);
                    Rectangle badge = new Rectangle(w - d, h - d, d - 1, d - 1);
                    Color fill = waitingNow ? Color.FromArgb(0xF5, 0x9E, 0x0B) : Color.FromArgb(0x22, 0xC5, 0x5E);
                    using (SolidBrush brush = new SolidBrush(fill)) g.FillEllipse(brush, badge);
                    using (Pen ring = new Pen(Color.FromArgb(0x10, 0x10, 0x10), Math.Max(1f, w / 16f))) g.DrawEllipse(ring, badge);
                    string text = waitingNow ? "!" : connected > 9 ? "9+" : connected.ToString(CultureInfo.InvariantCulture);
                    float points = (text.Length > 1 ? d * 0.5f : d * 0.68f) * 72f / g.DpiY;
                    using (Font font = new Font(FontFamily.GenericSansSerif, points, FontStyle.Bold, GraphicsUnit.Point))
                    using (StringFormat center = new StringFormat())
                    using (SolidBrush ink = new SolidBrush(Color.FromArgb(0x10, 0x10, 0x10)))
                    {
                        center.Alignment = StringAlignment.Center;
                        center.LineAlignment = StringAlignment.Center;
                        g.DrawString(text, font, ink, new RectangleF(badge.X, badge.Y + 0.5f, badge.Width + 1, badge.Height + 1), center);
                    }
                }
            }
            handle = bmp.GetHicon();
        }
        Icon next = Icon.FromHandle(handle);
        icon.Icon = next;
        if (drawnIcon != null) drawnIcon.Dispose();
        if (drawnHandle != IntPtr.Zero) DestroyIcon(drawnHandle);
        drawnIcon = next;
        drawnHandle = handle;
        drawnFor = key;
    }

    // The icon file's frames are PNG, which Icon.ToBitmap in .NET Framework decodes as noise,
    // so the frame nearest `size` (the smallest at least that big) is read as a PNG. Kept for
    // the next redraw; the size only changes with the display scale.
    static Bitmap picture;
    static int pictureSize;
    static Bitmap IconPicture(int size)
    {
        if (picture != null && pictureSize == size) return picture;
        Bitmap made = null;
        try
        {
            byte[] data = File.ReadAllBytes(iconPath);
            int count = BitConverter.ToUInt16(data, 4);
            int best = -1, bestSize = 0;
            for (int i = 0; i < count; i++)
            {
                int side = data[6 + 16 * i] == 0 ? 256 : data[6 + 16 * i];
                bool better = best < 0 || (side >= size && (bestSize < size || side < bestSize)) || (bestSize < size && side > bestSize);
                if (better)
                {
                    best = i;
                    bestSize = side;
                }
            }
            int entry = 6 + 16 * best;
            int length = BitConverter.ToInt32(data, entry + 8), offset = BitConverter.ToInt32(data, entry + 12);
            using (MemoryStream png = new MemoryStream(data, offset, length))
            using (Image image = Image.FromStream(png))
                made = new Bitmap(image);
        }
        catch (Exception)
        {
            using (Icon sized = new Icon(iconPath, new Size(size, size))) made = sized.ToBitmap();
        }
        if (picture != null) picture.Dispose();
        picture = made;
        pictureSize = size;
        return picture;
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
        stopControl = new ToolStripMenuItem("", null, delegate { Say("stop-control"); });
        stopControl.Visible = false;
        ToolStripMenuItem details = new ToolStripMenuItem(L.Details, null, delegate { OpenDetails(); });
        // Checked follows the agent's state lines only: turning access or the password on can end
        // in the administrator question or a refusal, and a No leaves the setting unchanged.
        // What lets more in takes a press that came as input (ByHand), as Allow does: checked before
        // a confirmation, whose message loop handles other input. Turning something off takes any press.
        accessItem = new ToolStripMenuItem(L.TerminalAccess, null, delegate { Widen(accessItem, "access"); });
        adminItem = new ToolStripMenuItem(L.TerminalAdmin, null, delegate { Widen(adminItem, "admin"); });
        adminItem.Visible = false;
        controlItem = new ToolStripMenuItem(L.ScreenControl, null, delegate { Widen(controlItem, "control"); });
        askItem = new ToolStripMenuItem(L.AskBefore, null, delegate
        {
            if (!askItem.Checked) Say("ask\t1");
            else if (!ByHand()) NotByHand("ask");
            else if (Confirm(L.AskOffConfirm)) Say("ask\t0");
        });

        requirePassword = new ToolStripMenuItem(L.RequirePassword, null, delegate
        {
            if (password.Length > 0)
            {
                if (!ByHand()) NotByHand("password");
                else if (Confirm(L.PasswordOffConfirm)) Say("password\toff");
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
        autostart = new ToolStripMenuItem(L.StartWithWindows, null, delegate { Widen(autostart, "autostart"); });
        openRoom = new ToolStripMenuItem(L.OpenRoom, null, delegate { OpenInBrowser(); });
        openRoom.Enabled = false;
        answerAi = new ToolStripMenuItem(L.AnswerAi, null, delegate { Widen(answerAi, "ai"); });
        ToolStripMenuItem quit = new ToolStripMenuItem(L.Quit, null, delegate { Say("quit"); ExitTray(); });
        menu.Items.AddRange(new ToolStripItem[] {
            header, stopControl, openRoom, details, new ToolStripSeparator(), accessItem, adminItem, controlItem, askItem, passwords, idleMenu, answerAi,
            rename, copyItem, changeRoom, autostart, new ToolStripSeparator(), quit,
        });
        return menu;
    }

    static bool AsAdmin() { return admin == "1" || admin == "always"; }

    // A switch of the menu: off at any press, on only at one that came as input.
    static void Widen(ToolStripMenuItem item, string name)
    {
        if (item.Checked) Say(name + "\t0");
        else if (ByHand()) Say(name + "\t1");
        else NotByHand(name);
    }

    // Has Windows start `exe` as administrator, which it asks the person about. From here, since the
    // press on this menu is what lets the question come to the front. Process.Start returns once it is
    // answered, so it waits on a thread of its own.
    static void Elevate(string exe, string args)
    {
        Thread t = new Thread(delegate ()
        {
            string said = "yes";
            try
            {
                ProcessStartInfo start = new ProcessStartInfo(exe, args);
                start.UseShellExecute = true;
                start.Verb = "runas";
                start.WindowStyle = ProcessWindowStyle.Hidden;
                Process.Start(start);
            }
            catch (Win32Exception e)
            {
                // ERROR_CANCELLED: they said no.
                said = e.NativeErrorCode == 1223 ? "no" : "failed\t" + e.Message.Replace('\t', ' ').Replace('\r', ' ').Replace('\n', ' ');
            }
            try { window.BeginInvoke(new MethodInvoker(delegate { Say("elevated\t" + said); })); }
            catch (InvalidOperationException) { /* the window is gone: the tray is closing */ }
        });
        t.SetApartmentState(ApartmentState.STA);
        t.IsBackground = true;
        t.Start();
    }

    // This computer's room in the person's own browser.
    static void OpenInBrowser()
    {
        if (!roomLink.StartsWith("https://", StringComparison.Ordinal) && !roomLink.StartsWith("http://", StringComparison.Ordinal)) return;
        try
        {
            ProcessStartInfo open = new ProcessStartInfo(roomLink + "?app");
            open.UseShellExecute = true;
            Process.Start(open);
        }
        catch (Win32Exception e) { Balloon(L.Title, string.Format(L.NotifyError, L.OpenRoom, e.Message)); }
    }

    static ToolStripMenuItem IdleItem(int minutes)
    {
        string text = minutes == 0 ? L.Never : string.Format(L.After, IdlePhrase(minutes));
        return new ToolStripMenuItem(text, null, delegate
        {
            // Later or never keeps this computer open longer.
            if (idle > 0 && (minutes == 0 || minutes > idle) && !ByHand()) NotByHand("idle");
            else Say("idle\t" + minutes.ToString(CultureInfo.InvariantCulture));
        });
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

    static void OpenAsk(string code, string account, string what)
    {
        if (asks.ContainsKey(code) || asks.Count >= 3) return;
        AskForm form = new AskForm(code, account, what);
        asks.Add(code, form);
        UpdateIcon();
        form.Show();
        // As Reveal does, without making it the active window.
        if (!IsWindowVisible(form.Handle)) ShowWindow(form.Handle, 4); // SW_SHOWNOACTIVATE
    }

    static void Unask(string code)
    {
        AskForm form;
        if (!asks.TryGetValue(code, out form)) return;
        asks.Remove(code);
        UpdateIcon();
        form.Silent = true;
        form.Close();
    }

    // `why` is the agent's reason for refusing the room or name last sent: the entry stays, to
    // correct it. The reason is a key, never a sentence, so it is worded here.
    static string JoinReason(string[] f)
    {
        if (f.Length < 2) return "";
        if (f[1] == "bad") return L.NotARoom;
        if (f[1] == "failed") return f.Length >= 3 ? Reason(f[2]) : "";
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

    // The code in what was pasted or typed, lowercase letters and digits, 1 to 32 of them, or
    // null. The agent checks it again with parseRoomInput; this keeps an obvious mistake in the
    // window that can say so.
    static string RoomCode(string input)
    {
        string s = (input ?? "").Trim();
        Match m = ShellLink.Match(s);
        if (!m.Success) m = JoinLink.Match(s);
        string raw = m.Success ? m.Groups[1].Value : BareCode.IsMatch(s) ? s : "";
        string c = Regex.Replace(raw.ToLowerInvariant(), "[^a-z0-9]", "");
        return c.Length >= 1 && c.Length <= 32 ? c : null;
    }

    static void SetDetails(string[] f)
    {
        agentId = f[2];
        relaysOpen = f[3];
        relaysAll = f[4];
        localAddress = f[5];
        publicSeen = f[6] == "1";
        lanShared = f[7] == "1";
        tried = Count(f[8]);
        connected = Count(f[9]);
        failed = Count(f[10]);
        lastFailed = f[11];
        waiting = f[12];
        version = f.Length > 13 ? f[13] : "";
        haveDetails = true;
        if (f[1] == "1") OpenDetails();
        else FillDetails();
    }

    static int Count(string s)
    {
        int n;
        return int.TryParse(s, NumberStyles.Integer, CultureInfo.InvariantCulture, out n) && n >= 0 ? n : 0;
    }

    // Shown at once with what the tray knows, then refreshed from the agent every 2 seconds
    // while it stays open.
    static void OpenDetails()
    {
        if (detailsWindow == null) BuildDetailsWindow();
        FillDetails();
        // On top for a moment, as the Join window: a process in the background cannot bring a
        // window in front of the one in use otherwise.
        detailsWindow.TopMost = true;
        Reveal(detailsWindow);
        detailsWindow.TopMost = false;
        Say("details\t0");
        detailsTimer.Start();
    }

    static void FillDetails()
    {
        if (detailsWindow == null) return;
        string pending = "\u2026";
        string[] values = new string[] {
            code.Length > 0 ? code.ToUpperInvariant() : L.NoRoom,
            name,
            haveDetails ? agentId : pending,
            !access ? L.Off : AsAdmin() ? L.OnAdmin : L.On,
            control ? L.On : L.Off,
            askForced ? L.AskForced : ask ? L.On : L.Off,
            password.Length > 0 ? L.PasswordOn : L.PasswordOff,
            idle == 0 ? L.Never : string.Format(L.After, IdlePhrase(idle)),
            devices.Length > 0 ? devices.ToUpperInvariant().Replace(",", ", ") : L.None,
            !haveDetails ? pending : waiting.Length > 0 ? waiting.Replace(",", ", ") : L.None,
            haveDetails ? string.Format(L.RelaysValue, relaysOpen, relaysAll) : pending,
            !haveDetails ? pending : localAddress.Length == 0 ? L.NoAddress : string.Format(lanShared ? L.LocalShared : L.LocalKept, localAddress),
            !haveDetails ? pending : publicSeen ? L.PublicFound : L.PublicMissing,
            !haveDetails ? pending : string.Format(L.ConnectionsValue, tried, connected, failed) + (lastFailed.Length > 0 ? string.Format(L.LastFailure, lastFailed) : ""),
            !haveDetails ? pending : version.Length > 0 ? version : L.None,
        };
        for (int i = 0; i < values.Length; i++) detailValues[i].Text = values[i];
        // The relays come last: with no room, or nothing that waits in one, none is connected.
        string hint = "";
        if (code.Length > 0)
        {
            bool on = access || control;
            if (!on && !answerAi.Checked) hint = L.HintAccessOff;
            else if (haveDetails && relaysOpen == "0") hint = L.HintNoRelays;
            else if (!on) hint = L.HintAccessOff;
            else if (failed > 0 && connected == 0) hint = L.HintFailed;
        }
        detailsHint.Text = hint;
        detailsHint.Visible = hint.Length > 0;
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

    static void BuildDetailsWindow()
    {
        detailsWindow = NewSmallWindow();
        detailsWindow.Text = L.DetailsTitle;
        int em = detailsWindow.Font.Height;
        TableLayoutPanel grid = NewGrid();

        TableLayoutPanel table = new TableLayoutPanel();
        table.AutoSize = true;
        table.AutoSizeMode = AutoSizeMode.GrowAndShrink;
        table.ColumnCount = 2;
        string[] labels = new string[] {
            L.LabelRoom, L.LabelName, L.LabelAgent, L.TerminalAccess, L.ScreenControl, L.AskBefore, L.Password, L.TurnOffIdle,
            L.LabelDevices, L.LabelWaiting, L.LabelRelays, L.LabelLocal, L.LabelPublic, L.LabelConnections, L.LabelVersion,
        };
        detailValues = new Label[labels.Length];
        Font bold = new Font(detailsWindow.Font, FontStyle.Bold);
        for (int i = 0; i < labels.Length; i++)
        {
            Label key = Line(labels[i], em);
            key.Font = bold;
            key.MaximumSize = new Size(em * 12, 0);
            Label value = Line("", em);
            value.MaximumSize = new Size(em * 22, 0);
            table.Controls.Add(key, 0, i);
            table.Controls.Add(value, 1, i);
            detailValues[i] = value;
        }
        grid.Controls.Add(table);

        detailsHint = Line("", em);
        detailsHint.MaximumSize = new Size(em * 34, 0);
        detailsHint.Margin = new Padding(3, 9, 3, 3);
        detailsHint.Visible = false;
        grid.Controls.Add(detailsHint);

        FlowLayoutPanel buttons = NewButtons();
        Button close = AddButton(buttons, L.Close, em, delegate { detailsWindow.Hide(); });
        grid.Controls.Add(buttons);
        detailsWindow.AcceptButton = close;
        detailsWindow.CancelButton = close;
        detailsWindow.Controls.Add(grid);

        detailsTimer = new System.Windows.Forms.Timer();
        detailsTimer.Interval = 2000;
        detailsTimer.Tick += delegate { Say("details\t0"); };
        detailsWindow.VisibleChanged += delegate { if (!detailsWindow.Visible) detailsTimer.Stop(); };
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
