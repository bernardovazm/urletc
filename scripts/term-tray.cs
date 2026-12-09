// The notification-area icon of the terminal agent on Windows (ARCHITECTURE section 5.8).
// scripts/term-win.mjs compiles it with Add-Type in a Windows PowerShell process of its own,
// started with -STA and the only one that references System.Windows.Forms and System.Drawing,
// so the PTY helper (scripts/term-win.cs) never loads WinForms. C# 5, ASCII only: Add-Type
// hands the file to the compiler without a byte order mark.
//
// One message per line on standard input and output, UTF-8, fields separated by TAB:
//   agent -> tray  state <room> <name> <password> <link> <agent id> <autostart 0|1> <devices>
//                  notify <title> <text>  |  show  |  alert <text>
//   tray -> agent  ready  |  newpass  |  autostart <0|1>  |  quit
// <devices> is "<code> since <HH:MM>" per device, joined by U+001F. End of input closes the
// tray, and the agent exits when the tray does. Closing the window only hides it; a WM_CLOSE
// from another program (taskkill without /F, Task Manager's End task) ends the tray.

using System;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

public static class UrletcTray
{
    static StreamWriter output;
    static NotifyIcon icon;
    static Form window;
    static TextBox room, name, password;
    static Label connected;
    static Button copyButton;
    static ToolStripMenuItem copyItem, autostart;
    static IconWindow iconWindow;
    static string link = "";
    static bool asking, exiting;

    const int WM_CLOSE = 0x0010, WM_SYSCOMMAND = 0x0112, SC_CLOSE = 0xF060;

    // A message box shown by the system on the active desktop, in front: this process starts
    // hidden, and a box of its own could stay behind other windows or never show.
    const MessageBoxOptions OnDesktop = MessageBoxOptions.DefaultDesktopOnly;

    [DllImport("user32.dll")]
    static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")]
    static extern bool ShowWindow(IntPtr hwnd, int cmd);

    public static int Run(string iconPath)
    {
        Application.EnableVisualStyles();
        // An exception ends the tray, and with it the agent, instead of waiting on a WinForms
        // error dialog.
        Application.SetUnhandledExceptionMode(UnhandledExceptionMode.ThrowException);
        output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
        output.NewLine = "\n";
        output.AutoFlush = true;

        BuildWindow(iconPath);
        // Lines from the agent are handled on this thread through the window, so its handle has
        // to exist before the window is first shown.
        IntPtr handle = window.Handle;

        ContextMenuStrip menu = new ContextMenuStrip();
        ToolStripMenuItem open = new ToolStripMenuItem("Open", null, delegate { Open(); });
        open.Font = new Font(open.Font, FontStyle.Bold);
        copyItem = new ToolStripMenuItem("Copy link", null, delegate { CopyLink(); });
        copyItem.Enabled = false;
        ToolStripMenuItem newPassword = new ToolStripMenuItem("New password\u2026", null, delegate { NewPassword(); });
        autostart = new ToolStripMenuItem("Start with Windows", null, delegate { Say("autostart\t" + (autostart.Checked ? "0" : "1")); });
        ToolStripMenuItem quit = new ToolStripMenuItem("Quit", null, delegate { Say("quit"); ExitTray(); });
        menu.Items.AddRange(new ToolStripItem[] { open, copyItem, newPassword, autostart, new ToolStripSeparator(), quit });

        icon = new NotifyIcon();
        icon.Icon = new Icon(iconPath, SystemInformation.SmallIconSize);
        icon.Text = "urletc";
        icon.ContextMenuStrip = menu;
        // The second click of a double click raises DoubleClick instead of MouseClick.
        icon.MouseClick += delegate (object sender, MouseEventArgs e) { if (e.Button == MouseButtons.Left) Open(); };
        icon.DoubleClick += delegate { Open(); };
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

    // The window. WM_SYSCOMMAND SC_CLOSE (its X button, Alt+F4, the system menu, and UI
    // Automation's WindowPattern.Close, which posts it) hides it. A bare WM_CLOSE comes from
    // another program and ends the tray. Form.CloseReason cannot tell the two apart: after a
    // cancelled close it keeps UserClosing, so a later WM_CLOSE from outside would read as the
    // user's too.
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
        else if (f[0] == "state" && f.Length >= 8) SetState(f);
        else if (f[0] == "notify" && f.Length >= 3 && f[2].Length > 0) icon.ShowBalloonTip(10000, f[1], f[2], ToolTipIcon.Info);
        else if (f[0] == "show") Open();
        else if (f[0] == "alert" && f.Length >= 2)
        {
            MessageBox.Show(f[1], "urletc", MessageBoxButtons.OK, MessageBoxIcon.Error, MessageBoxDefaultButton.Button1, OnDesktop);
            ExitTray();
        }
    }

    static void SetState(string[] f)
    {
        room.Text = f[1];
        name.Text = f[2];
        password.Text = f[3];
        link = f[4];
        copyItem.Enabled = copyButton.Enabled = link.Length > 0;
        autostart.Checked = f[6] == "1";
        string[] devices = f[7].Split(new char[] { '\u001f' }, StringSplitOptions.RemoveEmptyEntries);
        connected.Text = devices.Length == 0 ? "Nobody is connected." : "Connected: " + string.Join(", ", devices);
        string tip = "urletc \u00b7 " + f[2] + " \u00b7 " + devices.Length + " connected";
        icon.Text = tip.Length > 63 ? tip.Substring(0, 63) : tip;
    }

    static void Open()
    {
        window.TopMost = true;
        window.Show();
        // Windows applies the hidden start (STARTUPINFO SW_HIDE) to the first window a process
        // shows; a second ShowWindow is obeyed.
        if (!IsWindowVisible(window.Handle)) ShowWindow(window.Handle, 5); // SW_SHOW
        window.Activate();
        window.TopMost = false;
    }

    static void CopyLink()
    {
        DataObject data = new DataObject();
        data.SetData(DataFormats.UnicodeText, link);
        // The link holds the password: kept out of clipboard history and the cloud clipboard.
        data.SetData("CanIncludeInClipboardHistory", new MemoryStream(BitConverter.GetBytes(0)));
        data.SetData("CanUploadToCloudClipboard", new MemoryStream(BitConverter.GetBytes(0)));
        try
        {
            Clipboard.SetDataObject(data, true, 5, 100);
        }
        catch (Exception e)
        {
            icon.ShowBalloonTip(10000, "urletc: the link was not copied", e.Message, ToolTipIcon.Warning);
        }
    }

    static void NewPassword()
    {
        if (asking) return;
        asking = true;
        try
        {
            DialogResult answer = MessageBox.Show(
                "Make a new password and cut off every connected device now?\n\n" +
                "The old password and link stop working, and every shell and command ends. Anything a device set up to run outside them, " +
                "such as a scheduled task, keeps running: the notification that follows lists the startup places that changed.",
                "urletc", MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2, OnDesktop);
            // A WM_CLOSE handled while the box was up ended the tray: no new password then.
            if (answer == DialogResult.Yes && !exiting) Say("newpass");
        }
        finally
        {
            asking = false;
        }
    }

    static void BuildWindow(string iconPath)
    {
        window = new TrayWindow();
        window.Text = "urletc";
        window.Icon = new Icon(iconPath);
        window.Font = SystemFonts.MessageBoxFont;
        window.FormBorderStyle = FormBorderStyle.FixedDialog;
        window.MaximizeBox = false;
        window.MinimizeBox = false;
        window.StartPosition = FormStartPosition.CenterScreen;
        window.AutoSize = true;
        window.AutoSizeMode = AutoSizeMode.GrowAndShrink;
        window.Padding = new Padding(12);
        // TrayWindow keeps WM_CLOSE from the form, so only ExitTray and the end of the Windows
        // session close it; the session's end has to end the tray too.
        window.FormClosed += delegate (object sender, FormClosedEventArgs e)
        {
            if (e.CloseReason != CloseReason.ApplicationExitCall) ExitTray();
        };

        TableLayoutPanel grid = new TableLayoutPanel();
        grid.AutoSize = true;
        grid.AutoSizeMode = AutoSizeMode.GrowAndShrink;
        grid.ColumnCount = 2;
        AddWide(grid, Line("This computer's terminal can be used from anywhere with:"));
        room = AddField(grid, "Room");
        name = AddField(grid, "Name");
        password = AddField(grid, "Password");

        FlowLayoutPanel buttons = new FlowLayoutPanel();
        buttons.AutoSize = true;
        buttons.AutoSizeMode = AutoSizeMode.GrowAndShrink;
        copyButton = AddButton(buttons, "Copy link", CopyLink);
        copyButton.Enabled = false;
        AddButton(buttons, "New password\u2026", NewPassword);
        AddWide(grid, buttons);

        connected = Line("Nobody is connected.");
        AddWide(grid, connected);
        AddWide(grid, Line("Anyone with these can run commands here as " + Environment.UserName + ". New password cuts everyone off."));
        AddWide(grid, Line("The icon stays in the notification area (under ^ if hidden). Quit from it to stop."));
        window.Controls.Add(grid);
    }

    static Label Line(string text)
    {
        Label l = new Label();
        l.AutoSize = true;
        l.MaximumSize = new Size(380, 0);
        l.Margin = new Padding(3, 6, 3, 6);
        l.Text = text;
        return l;
    }

    static void AddWide(TableLayoutPanel grid, Control c)
    {
        grid.Controls.Add(c);
        grid.SetColumnSpan(c, 2);
    }

    static TextBox AddField(TableLayoutPanel grid, string label)
    {
        Label l = Line(label);
        l.Anchor = AnchorStyles.Left;
        TextBox t = new TextBox();
        t.ReadOnly = true;
        t.BorderStyle = BorderStyle.None;
        t.Width = 260;
        t.Anchor = AnchorStyles.Left;
        grid.Controls.Add(l);
        grid.Controls.Add(t);
        return t;
    }

    static Button AddButton(FlowLayoutPanel panel, string text, MethodInvoker click)
    {
        Button b = new Button();
        b.AutoSize = true;
        b.Text = text;
        b.Click += delegate { click(); };
        panel.Controls.Add(b);
        return b;
    }
}
