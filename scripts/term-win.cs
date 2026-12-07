// The Windows side of terminal and screen share (ARCHITECTURE section 5.8), loaded by
// scripts/term-win.mjs into a Windows PowerShell process with Add-Type. Windows PowerShell 5.1
// ships with every Windows 10 and 11 and compiles C# at run time, so the download stays one
// JavaScript file run by the signed node.exe, with no executable or native module of its own to
// install, sign or have SmartScreen judge. Add-Type compiles C# 5: no string interpolation,
// no expression-bodied members, no `out var`.
//
// It speaks frames on its own standard input and output: type u8, length u32 LE, payload. The
// first bytes it writes are the magic "URLETC1\n", so anything PowerShell printed before (a
// compile error, a policy refusal) reads as text and not as frames.
//
//   pty mode     a shell on a pseudo console (ConPTY, Windows 10 1809+) inside a job object
//                that kills every process the shell started when the session ends or this
//                process dies
//   screen mode  captures of the whole virtual desktop (GDI BitBlt) and input (SetCursorPos,
//                SendInput), per-monitor DPI aware so coordinates are physical pixels

using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public static class UrletcHelper
{
    // host -> helper
    const byte START = 1, IN = 2, RESIZE = 3, CAPTURE = 4, MOVE = 5, BUTTON = 6, WHEEL = 7, KEY = 8, QUIT = 9;
    // helper -> host
    const byte READY = 0x10, OUT = 0x11, EXIT = 0x12, FRAME = 0x13, ERROR = 0x14;

    static Stream stdout;
    static readonly object outLock = new object();

    static void Send(byte type, byte[] data, int offset, int count)
    {
        lock (outLock)
        {
            byte[] h = new byte[5];
            h[0] = type;
            h[1] = (byte)count; h[2] = (byte)(count >> 8); h[3] = (byte)(count >> 16); h[4] = (byte)(count >> 24);
            stdout.Write(h, 0, 5);
            if (count > 0) stdout.Write(data, offset, count);
            stdout.Flush();
        }
    }

    static void SendText(byte type, string s)
    {
        byte[] b = Encoding.UTF8.GetBytes(s);
        Send(type, b, 0, b.Length);
    }

    static bool ReadExact(Stream s, byte[] buf, int n)
    {
        int o = 0;
        while (o < n)
        {
            int r = s.Read(buf, o, n - o);
            if (r <= 0) return false;
            o += r;
        }
        return true;
    }

    static int I32(byte[] b, int o) { return b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24); }
    static int U16(byte[] b, int o) { return b[o] | (b[o + 1] << 8); }
    static void Put32(byte[] b, int o, int v) { b[o] = (byte)v; b[o + 1] = (byte)(v >> 8); b[o + 2] = (byte)(v >> 16); b[o + 3] = (byte)(v >> 24); }

    // START: mode u8 (1 pty, 2 screen), cols u16, rows u16, then strings as length u32 + UTF-8:
    // the command line, the working directory, then one "NAME=value" per environment variable.
    static List<string> Strings(byte[] b, int o)
    {
        List<string> list = new List<string>();
        while (o + 4 <= b.Length)
        {
            int n = I32(b, o);
            o += 4;
            if (n < 0 || o + n > b.Length) break;
            list.Add(Encoding.UTF8.GetString(b, o, n));
            o += n;
        }
        return list;
    }

    public static int Run()
    {
        Stream stdin = Console.OpenStandardInput();
        stdout = Console.OpenStandardOutput();
        byte[] magic = Encoding.ASCII.GetBytes("URLETC1\n");
        lock (outLock) { stdout.Write(magic, 0, magic.Length); stdout.Flush(); }
        Pty pty = null;
        Screen screen = null;
        byte[] head = new byte[5];
        try
        {
            while (ReadExact(stdin, head, 5))
            {
                int len = I32(head, 1);
                if (len < 0 || len > (16 << 20)) break;
                byte[] b = new byte[len];
                if (!ReadExact(stdin, b, len)) break;
                byte t = head[0];
                if (t == QUIT) break;
                if (t == START && pty == null && screen == null)
                {
                    if (b[0] == 1)
                    {
                        List<string> s = Strings(b, 5);
                        pty = new Pty();
                        pty.Start(s[0], s[1], s.GetRange(2, s.Count - 2), (short)U16(b, 1), (short)U16(b, 3));
                    }
                    else
                    {
                        screen = new Screen();
                        SendText(READY, "{}");
                    }
                }
                else if (t == IN && pty != null) pty.Write(b);
                else if (t == RESIZE && pty != null) pty.Resize((short)U16(b, 0), (short)U16(b, 2));
                else if (screen != null)
                {
                    if (t == CAPTURE) screen.Capture();
                    else if (t == MOVE) screen.Move(I32(b, 0), I32(b, 4));
                    else if (t == BUTTON) screen.Button(b[0], b[1] == 1);
                    else if (t == WHEEL) screen.Wheel(I32(b, 0), I32(b, 4));
                    else if (t == KEY) screen.Key(U16(b, 0), b[2] == 1);
                }
            }
        }
        catch (Exception e)
        {
            try { SendText(ERROR, e.ToString()); } catch { }
        }
        if (pty != null) pty.Kill();
        return 0;
    }

    // ---------------- pseudo console ----------------

    [StructLayout(LayoutKind.Sequential)]
    struct COORD { public short X; public short Y; }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO
    {
        public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
        public int dwX; public int dwY; public int dwXSize; public int dwYSize; public int dwXCountChars; public int dwYCountChars;
        public int dwFillAttribute; public int dwFlags; public short wShowWindow; public short cbReserved2; public IntPtr lpReserved2;
        public IntPtr hStdInput; public IntPtr hStdOutput; public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct STARTUPINFOEX { public STARTUPINFO StartupInfo; public IntPtr lpAttributeList; }

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION { public IntPtr hProcess; public IntPtr hThread; public int dwProcessId; public int dwThreadId; }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize; public uint ActiveProcessLimit;
        public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct IO_COUNTERS
    {
        public ulong ReadOperationCount; public ulong WriteOperationCount; public ulong OtherOperationCount;
        public ulong ReadTransferCount; public ulong WriteTransferCount; public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation; public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit; public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern int CreatePseudoConsole(COORD size, SafeFileHandle hInput, SafeFileHandle hOutput, uint dwFlags, out IntPtr phPC);
    [DllImport("kernel32.dll")]
    static extern int ResizePseudoConsole(IntPtr hPC, COORD size);
    [DllImport("kernel32.dll")]
    static extern void ClosePseudoConsole(IntPtr hPC);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CreatePipe(out SafeFileHandle hReadPipe, out SafeFileHandle hWritePipe, IntPtr lpPipeAttributes, int nSize);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool InitializeProcThreadAttributeList(IntPtr lpAttributeList, int dwAttributeCount, int dwFlags, ref IntPtr lpSize);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool UpdateProcThreadAttribute(IntPtr lpAttributeList, uint dwFlags, IntPtr attribute, IntPtr lpValue, IntPtr cbSize, IntPtr lpPreviousValue, IntPtr lpReturnSize);
    [DllImport("kernel32.dll")]
    static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcessW(string lpApplicationName, StringBuilder lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes,
        bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFOEX lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, int cbInfo);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateJobObject(IntPtr hJob, uint exitCode);
    [DllImport("kernel32.dll")]
    static extern uint ResumeThread(IntPtr hThread);
    [DllImport("kernel32.dll")]
    static extern uint WaitForSingleObject(IntPtr h, uint ms);
    [DllImport("kernel32.dll")]
    static extern bool GetExitCodeProcess(IntPtr h, out uint code);
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr h);

    class Pty
    {
        IntPtr hpc = IntPtr.Zero, job = IntPtr.Zero, process = IntPtr.Zero;
        FileStream input;
        readonly object inLock = new object();
        int killed;

        public void Start(string commandLine, string cwd, List<string> env, short cols, short rows)
        {
            SafeFileHandle inRead, inWrite, outRead, outWrite;
            if (!CreatePipe(out inRead, out inWrite, IntPtr.Zero, 0) || !CreatePipe(out outRead, out outWrite, IntPtr.Zero, 0))
                throw new Exception("CreatePipe failed: " + Marshal.GetLastWin32Error());
            COORD size = new COORD();
            size.X = cols; size.Y = rows;
            int hr = CreatePseudoConsole(size, inRead, outWrite, 0, out hpc);
            if (hr != 0) throw new Exception("This Windows has no pseudo console (ConPTY needs Windows 10 1809 or later): " + hr);
            // The pseudo console holds its own duplicates of these two ends.
            inRead.Dispose();
            outWrite.Dispose();

            job = CreateJobObjectW(IntPtr.Zero, null);
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            info.BasicLimitInformation.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, ref info, Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION))))
                throw new Exception("Could not create the job object: " + Marshal.GetLastWin32Error());

            IntPtr attrSize = IntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref attrSize);
            IntPtr attrs = Marshal.AllocHGlobal(attrSize);
            if (!InitializeProcThreadAttributeList(attrs, 1, 0, ref attrSize)) throw new Exception("InitializeProcThreadAttributeList failed");
            // PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE
            if (!UpdateProcThreadAttribute(attrs, 0, (IntPtr)0x00020016, hpc, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero))
                throw new Exception("UpdateProcThreadAttribute failed: " + Marshal.GetLastWin32Error());

            STARTUPINFOEX si = new STARTUPINFOEX();
            si.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
            // STARTF_USESTDHANDLES with no handles: this process's own standard handles are the
            // pipes to the agent, and the shell must not inherit those instead of the console.
            si.StartupInfo.dwFlags = 0x100;
            si.lpAttributeList = attrs;

            StringBuilder block = new StringBuilder();
            foreach (string kv in env) { block.Append(kv); block.Append('\0'); }
            block.Append('\0');
            IntPtr envPtr = Marshal.StringToHGlobalUni(block.ToString());

            PROCESS_INFORMATION pi;
            // CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT
            bool ok = CreateProcessW(null, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero, false, 0x4 | 0x400 | 0x80000, envPtr, cwd, ref si, out pi);
            int err = Marshal.GetLastWin32Error();
            Marshal.FreeHGlobal(envPtr);
            DeleteProcThreadAttributeList(attrs);
            Marshal.FreeHGlobal(attrs);
            if (!ok) throw new Exception("Could not start " + commandLine + ": error " + err);
            if (!AssignProcessToJobObject(job, pi.hProcess))
            {
                int e = Marshal.GetLastWin32Error();
                TerminateProcessTree(pi);
                throw new Exception("Could not put the shell in a job object: " + e);
            }
            ResumeThread(pi.hThread);
            CloseHandle(pi.hThread);
            process = pi.hProcess;
            input = new FileStream(inWrite, FileAccess.Write, 1, false);

            SendText(READY, "{\"pid\":" + pi.dwProcessId + "}");
            FileStream output = new FileStream(outRead, FileAccess.Read, 1, false);
            Thread reader = new Thread(delegate ()
            {
                byte[] buf = new byte[16384];
                try
                {
                    int n;
                    while ((n = output.Read(buf, 0, buf.Length)) > 0) Send(OUT, buf, 0, n);
                }
                catch { }
            });
            reader.IsBackground = true;
            reader.Start();
            Thread waiter = new Thread(delegate ()
            {
                WaitForSingleObject(process, 0xFFFFFFFF);
                uint code;
                GetExitCodeProcess(process, out code);
                // Let the last output through, then close the console, which ends the reader.
                Thread.Sleep(200);
                ClosePseudoConsole(hpc);
                reader.Join(2000);
                byte[] c = new byte[4];
                Put32(c, 0, (int)code);
                Send(EXIT, c, 0, 4);
            });
            waiter.IsBackground = true;
            waiter.Start();
        }

        static void TerminateProcessTree(PROCESS_INFORMATION pi)
        {
            try { System.Diagnostics.Process.GetProcessById(pi.dwProcessId).Kill(); } catch { }
            CloseHandle(pi.hThread);
            CloseHandle(pi.hProcess);
        }

        public void Write(byte[] b)
        {
            lock (inLock)
            {
                try { input.Write(b, 0, b.Length); input.Flush(); } catch { }
            }
        }

        public void Resize(short cols, short rows)
        {
            COORD size = new COORD();
            size.X = cols; size.Y = rows;
            ResizePseudoConsole(hpc, size);
        }

        public void Kill()
        {
            if (Interlocked.Exchange(ref killed, 1) == 1) return;
            if (job != IntPtr.Zero) TerminateJobObject(job, 1);
        }
    }

    // ---------------- screen ----------------

    [StructLayout(LayoutKind.Sequential)]
    struct BITMAPINFOHEADER
    {
        public uint biSize; public int biWidth; public int biHeight; public ushort biPlanes; public ushort biBitCount;
        public uint biCompression; public uint biSizeImage; public int biXPelsPerMeter; public int biYPelsPerMeter; public uint biClrUsed; public uint biClrImportant;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct POINT { public int X; public int Y; }

    [StructLayout(LayoutKind.Sequential)]
    struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }

    [StructLayout(LayoutKind.Sequential)]
    struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }

    [StructLayout(LayoutKind.Explicit)]
    struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }

    [StructLayout(LayoutKind.Sequential)]
    struct INPUT { public uint type; public INPUTUNION u; }

    [DllImport("user32.dll")]
    static extern IntPtr SetThreadDpiAwarenessContext(IntPtr ctx);
    [DllImport("user32.dll")]
    static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")]
    static extern IntPtr GetDC(IntPtr hwnd);
    [DllImport("user32.dll")]
    static extern int ReleaseDC(IntPtr hwnd, IntPtr hdc);
    [DllImport("gdi32.dll")]
    static extern IntPtr CreateCompatibleDC(IntPtr hdc);
    [DllImport("gdi32.dll")]
    static extern bool DeleteDC(IntPtr hdc);
    [DllImport("gdi32.dll")]
    static extern IntPtr CreateDIBSection(IntPtr hdc, ref BITMAPINFOHEADER bmi, uint usage, out IntPtr bits, IntPtr section, uint offset);
    [DllImport("gdi32.dll")]
    static extern IntPtr SelectObject(IntPtr hdc, IntPtr obj);
    [DllImport("gdi32.dll")]
    static extern bool DeleteObject(IntPtr obj);
    [DllImport("gdi32.dll")]
    static extern bool BitBlt(IntPtr dst, int x, int y, int w, int h, IntPtr src, int sx, int sy, uint rop);
    [DllImport("user32.dll")]
    static extern bool GetCursorPos(out POINT p);
    [DllImport("user32.dll")]
    static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll", SetLastError = true)]
    static extern uint SendInput(uint n, INPUT[] inputs, int size);

    class Screen
    {
        int vx, vy, w, h;
        IntPtr mem = IntPtr.Zero, dib = IntPtr.Zero, old = IntPtr.Zero, bits = IntPtr.Zero;

        public Screen()
        {
            // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, for this thread, which makes every
            // call below: coordinates and sizes are physical pixels on every monitor.
            try { SetThreadDpiAwarenessContext((IntPtr)(-4)); } catch { }
        }

        void Prepare()
        {
            int nx = GetSystemMetrics(76), ny = GetSystemMetrics(77), nw = GetSystemMetrics(78), nh = GetSystemMetrics(79);
            if (dib != IntPtr.Zero && nx == vx && ny == vy && nw == w && nh == h) return;
            Release();
            vx = nx; vy = ny; w = nw; h = nh;
            IntPtr screen = GetDC(IntPtr.Zero);
            mem = CreateCompatibleDC(screen);
            BITMAPINFOHEADER bmi = new BITMAPINFOHEADER();
            bmi.biSize = (uint)Marshal.SizeOf(typeof(BITMAPINFOHEADER));
            bmi.biWidth = w;
            bmi.biHeight = -h; // top-down rows
            bmi.biPlanes = 1;
            bmi.biBitCount = 32;
            dib = CreateDIBSection(screen, ref bmi, 0, out bits, IntPtr.Zero, 0);
            old = SelectObject(mem, dib);
            ReleaseDC(IntPtr.Zero, screen);
        }

        void Release()
        {
            if (mem != IntPtr.Zero) { SelectObject(mem, old); DeleteDC(mem); mem = IntPtr.Zero; }
            if (dib != IntPtr.Zero) { DeleteObject(dib); dib = IntPtr.Zero; }
        }

        // FRAME: width i32, height i32, pointer x i32, pointer y i32, then BGRA rows, top first.
        // A width of 0 means the desktop could not be read: the lock screen, a UAC prompt or
        // another secure desktop is showing.
        public void Capture()
        {
            Prepare();
            IntPtr screen = GetDC(IntPtr.Zero);
            bool ok = BitBlt(mem, 0, 0, w, h, screen, vx, vy, 0x00CC0020 | 0x40000000); // SRCCOPY | CAPTUREBLT
            ReleaseDC(IntPtr.Zero, screen);
            POINT p;
            GetCursorPos(out p);
            int n = ok ? w * h * 4 : 0;
            byte[] frame = new byte[16 + n];
            Put32(frame, 0, ok ? w : 0);
            Put32(frame, 4, ok ? h : 0);
            Put32(frame, 8, p.X - vx);
            Put32(frame, 12, p.Y - vy);
            if (ok) Marshal.Copy(bits, frame, 16, n);
            Send(FRAME, frame, 0, frame.Length);
        }

        public void Move(int x, int y)
        {
            SetCursorPos(vx + x, vy + y);
        }

        static void Input(INPUT i)
        {
            SendInput(1, new INPUT[] { i }, Marshal.SizeOf(typeof(INPUT)));
        }

        // MouseEvent.button numbering: 0 main, 1 middle, 2 secondary, 3 back, 4 forward.
        public void Button(int b, bool down)
        {
            INPUT i = new INPUT();
            i.type = 0;
            uint[] downFlags = { 0x2, 0x20, 0x8, 0x80, 0x80 };
            uint[] upFlags = { 0x4, 0x40, 0x10, 0x100, 0x100 };
            if (b < 0 || b > 4) return;
            i.u.mi.dwFlags = down ? downFlags[b] : upFlags[b];
            if (b >= 3) i.u.mi.mouseData = (uint)(b == 3 ? 1 : 2); // XBUTTON1, XBUTTON2
            Input(i);
        }

        // Notches, positive meaning down or right as WheelEvent counts them.
        public void Wheel(int dx, int dy)
        {
            if (dy != 0)
            {
                INPUT i = new INPUT();
                i.type = 0;
                i.u.mi.dwFlags = 0x800; // MOUSEEVENTF_WHEEL: positive scrolls up
                i.u.mi.mouseData = (uint)(-dy * 120);
                Input(i);
            }
            if (dx != 0)
            {
                INPUT i = new INPUT();
                i.type = 0;
                i.u.mi.dwFlags = 0x1000; // MOUSEEVENTF_HWHEEL: positive scrolls right
                i.u.mi.mouseData = (uint)(dx * 120);
                Input(i);
            }
        }

        // A set-1 scan code, with 0xE000 for keys behind the E0 prefix.
        public void Key(int scan, bool down)
        {
            INPUT i = new INPUT();
            i.type = 1;
            i.u.ki.wScan = (ushort)(scan & 0xFF);
            i.u.ki.dwFlags = 0x8 | ((scan & 0xE000) == 0xE000 ? 0x1u : 0u) | (down ? 0u : 0x2u); // SCANCODE, EXTENDEDKEY, KEYUP
            Input(i);
        }
    }
}
