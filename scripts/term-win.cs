// The Windows side of the terminal agent (ARCHITECTURE section 5.8), loaded by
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
//   pty mode   a shell on a pseudo console (ConPTY, Windows 10 1809+)
//   pipe mode  one command with no console window, its standard output and error on separate
//              frames and its standard input at end of file
//
// Either way the child runs in a job object that kills every process it started when the
// session ends or this process dies.
//
// Run serves one session on the standard input and output. Serve, started as administrator, serves
// one on each connection it makes to a named pipe of the agent.

using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public static class UrletcHelper
{
    // host -> helper
    const byte START = 1, IN = 2, RESIZE = 3, QUIT = 4, INPUTS = 5, SCREEN = 6, RELEASE = 7;
    // helper -> host; OUT is the pseudo console's output or the command's standard output
    const byte READY = 0x10, OUT = 0x11, EXIT = 0x12, STDERR = 0x13, ERROR = 0x14, STATUS = 0x15, SCREENS = 0x16;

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

    // START: mode u8 (1 pty, 2 pipe), cols u16, rows u16, then strings as length u32 + UTF-8:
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
        new Session(Console.OpenStandardInput(), Console.OpenStandardOutput()).Loop();
        return 0;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetNamedPipeServerProcessId(SafePipeHandle pipe, out uint pid);

    // One connection waits for a START; the next is made once it came. This process, and every
    // program it started, ends when the one that waits is closed: the agent turned this off, or is
    // gone. The pipe has to be the agent's own, whose name another process could have taken.
    public static int Serve(string name, int agent)
    {
        while (true)
        {
            NamedPipeClientStream pipe = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous, TokenImpersonationLevel.Anonymous);
            pipe.Connect(10000);
            uint server;
            if (!GetNamedPipeServerProcessId(pipe.SafePipeHandle, out server) || server != (uint)agent) return 1;
            Session session = new Session(pipe, pipe);
            Thread t = new Thread(delegate () { session.Loop(); pipe.Dispose(); });
            t.IsBackground = true;
            t.Start();
            session.Used.WaitOne();
            if (!session.Started) return 0;
        }
    }

    // One program and the frames about it.
    class Session
    {
        readonly Stream input, output;
        readonly object gate = new object();
        /// <summary>Set once START came, or the other side left before it.</summary>
        public readonly ManualResetEvent Used = new ManualResetEvent(false);
        public volatile bool Started;

        public Session(Stream input, Stream output)
        {
            this.input = input;
            this.output = output;
        }

        public void Send(byte type, byte[] data, int offset, int count)
        {
            lock (gate)
            {
                byte[] h = new byte[5];
                h[0] = type;
                h[1] = (byte)count; h[2] = (byte)(count >> 8); h[3] = (byte)(count >> 16); h[4] = (byte)(count >> 24);
                // The agent may have left already, which Loop sees too.
                try
                {
                    output.Write(h, 0, 5);
                    if (count > 0) output.Write(data, offset, count);
                    output.Flush();
                }
                catch (IOException) { }
                catch (ObjectDisposedException) { }
                catch (InvalidOperationException) { }
            }
        }

        public void SendText(byte type, string s)
        {
            byte[] b = Encoding.UTF8.GetBytes(s);
            Send(type, b, 0, b.Length);
        }

        public void Loop()
        {
            Child child = null;
            byte[] head = new byte[5];
            try
            {
                byte[] magic = Encoding.ASCII.GetBytes("URLETC1\n");
                lock (gate) { output.Write(magic, 0, magic.Length); output.Flush(); }
                while (ReadExact(input, head, 5))
                {
                    int len = I32(head, 1);
                    if (len < 0 || len > (16 << 20)) break;
                    byte[] b = new byte[len];
                    if (!ReadExact(input, b, len)) break;
                    byte t = head[0];
                    if (t == QUIT) break;
                    if (t == START && child == null)
                    {
                        Started = true;
                        Used.Set();
                        List<string> s = Strings(b, 5);
                        if (b[0] == 3) child = new Control(this, s);
                        else
                        {
                            List<string> env = s.GetRange(2, s.Count - 2);
                            if (b[0] == 1) child = new Pty(this, s[0], s[1], env, (short)U16(b, 1), (short)U16(b, 3));
                            else child = new Pipe(this, s[0], s[1], env);
                        }
                    }
                    else if (t == IN && child != null) child.Write(b);
                    else if (t == RESIZE && child != null) child.Resize((short)U16(b, 0), (short)U16(b, 2));
                    else if (t == INPUTS && child != null) child.Input(b);
                    else if (t == SCREEN && child != null) child.Screen(I32(b, 0));
                    else if (t == RELEASE && child is Control)
                    {
                        child.Kill();
                        child = null;
                        Send(EXIT, new byte[4], 0, 4);
                    }
                }
            }
            catch (Exception e)
            {
                SendText(ERROR, e.ToString());
            }
            if (child != null) child.Kill();
            Used.Set();
        }
    }

    // ---------------- processes ----------------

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
    static extern bool SetHandleInformation(SafeFileHandle hObject, uint dwMask, uint dwFlags);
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

    // A STARTUPINFOEX attribute list holding one attribute. value must stay valid until
    // Spawn has deleted the list.
    static IntPtr Attributes(int attribute, IntPtr value, int size)
    {
        IntPtr n = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref n);
        IntPtr list = Marshal.AllocHGlobal(n);
        if (!InitializeProcThreadAttributeList(list, 1, 0, ref n)) throw new Exception("InitializeProcThreadAttributeList failed: " + Marshal.GetLastWin32Error());
        if (!UpdateProcThreadAttribute(list, 0, (IntPtr)attribute, value, (IntPtr)size, IntPtr.Zero, IntPtr.Zero))
            throw new Exception("UpdateProcThreadAttribute failed: " + Marshal.GetLastWin32Error());
        return list;
    }

    // The program a command line starts, for messages: a pipe-mode line ends in a long encoded
    // command.
    static string Program(string commandLine)
    {
        if (commandLine.StartsWith("\""))
        {
            int q = commandLine.IndexOf('"', 1);
            return q > 0 ? commandLine.Substring(1, q - 1) : commandLine;
        }
        int sp = commandLine.IndexOf(' ');
        return sp > 0 ? commandLine.Substring(0, sp) : commandLine;
    }

    abstract class Child
    {
        protected readonly Session session;
        IntPtr job = IntPtr.Zero;
        int killed;

        protected Child(Session session) { this.session = session; }

        // Starts the child suspended, puts it in a new job object and only then lets it run, so
        // nothing it starts is outside the job. Frees si's attribute list; returns the process.
        protected IntPtr Spawn(string commandLine, string cwd, List<string> env, uint flags, bool inherit, ref STARTUPINFOEX si, out int pid)
        {
            job = CreateJobObjectW(IntPtr.Zero, null);
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            info.BasicLimitInformation.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, ref info, Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION))))
                throw new Exception("Could not create the job object: " + Marshal.GetLastWin32Error());

            StringBuilder block = new StringBuilder();
            foreach (string kv in env) { block.Append(kv); block.Append('\0'); }
            block.Append('\0');
            IntPtr envPtr = Marshal.StringToHGlobalUni(block.ToString());

            si.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
            PROCESS_INFORMATION pi;
            // CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT
            bool ok = CreateProcessW(null, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero, inherit, flags | 0x4 | 0x400 | 0x80000, envPtr, cwd, ref si, out pi);
            int err = Marshal.GetLastWin32Error();
            Marshal.FreeHGlobal(envPtr);
            DeleteProcThreadAttributeList(si.lpAttributeList);
            Marshal.FreeHGlobal(si.lpAttributeList);
            if (!ok) throw new Exception("Could not start " + Program(commandLine) + ": error " + err);
            if (!AssignProcessToJobObject(job, pi.hProcess))
            {
                int e = Marshal.GetLastWin32Error();
                try { System.Diagnostics.Process.GetProcessById(pi.dwProcessId).Kill(); } catch { }
                CloseHandle(pi.hThread);
                CloseHandle(pi.hProcess);
                throw new Exception("Could not put the process in a job object: " + e);
            }
            ResumeThread(pi.hThread);
            CloseHandle(pi.hThread);
            pid = pi.dwProcessId;
            return pi.hProcess;
        }

        protected static uint Wait(IntPtr process)
        {
            WaitForSingleObject(process, 0xFFFFFFFF);
            uint code;
            GetExitCodeProcess(process, out code);
            return code;
        }

        protected void SendExit(uint code)
        {
            byte[] c = new byte[4];
            c[0] = (byte)code; c[1] = (byte)(code >> 8); c[2] = (byte)(code >> 16); c[3] = (byte)(code >> 24);
            session.Send(EXIT, c, 0, 4);
        }

        protected static Thread Background(ThreadStart run)
        {
            Thread t = new Thread(run);
            t.IsBackground = true;
            t.Start();
            return t;
        }

        // Copies a pipe to frames of one type until the pipe closes.
        protected Thread Pump(SafeFileHandle pipe, byte type)
        {
            FileStream s = new FileStream(pipe, FileAccess.Read, 1, false);
            return Background(delegate ()
            {
                byte[] buf = new byte[16384];
                try
                {
                    int n;
                    while ((n = s.Read(buf, 0, buf.Length)) > 0) session.Send(type, buf, 0, n);
                }
                catch { }
            });
        }

        public virtual void Write(byte[] b) { }
        public virtual void Resize(short cols, short rows) { }
        public virtual void Input(byte[] b) { }
        public virtual void Screen(int index) { }

        public virtual void Kill()
        {
            if (Interlocked.Exchange(ref killed, 1) == 1) return;
            if (job != IntPtr.Zero) TerminateJobObject(job, 1);
        }
    }

    class Pty : Child
    {
        IntPtr hpc = IntPtr.Zero;
        FileStream input;
        readonly object inLock = new object();

        public Pty(Session session, string commandLine, string cwd, List<string> env, short cols, short rows) : base(session)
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

            STARTUPINFOEX si = new STARTUPINFOEX();
            // STARTF_USESTDHANDLES with no handles: this process's own standard handles are the
            // pipes to the agent, and the shell must not inherit those instead of the console.
            si.StartupInfo.dwFlags = 0x100;
            si.lpAttributeList = Attributes(0x00020016, hpc, IntPtr.Size); // PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE
            int pid;
            IntPtr process = Spawn(commandLine, cwd, env, 0, false, ref si, out pid);
            input = new FileStream(inWrite, FileAccess.Write, 1, false);

            session.SendText(READY, "{\"pid\":" + pid + "}");
            Thread reader = Pump(outRead, OUT);
            Background(delegate ()
            {
                uint code = Wait(process);
                // Let the last output through, then close the console, which ends the reader.
                Thread.Sleep(200);
                ClosePseudoConsole(hpc);
                reader.Join(2000);
                SendExit(code);
            });
        }

        public override void Write(byte[] b)
        {
            lock (inLock)
            {
                try { input.Write(b, 0, b.Length); input.Flush(); } catch { }
            }
        }

        public override void Resize(short cols, short rows)
        {
            COORD size = new COORD();
            size.X = cols; size.Y = rows;
            ResizePseudoConsole(hpc, size);
        }
    }

    class Pipe : Child
    {
        public Pipe(Session session, string commandLine, string cwd, List<string> env) : base(session)
        {
            SafeFileHandle inRead, inWrite, outRead, outWrite, errRead, errWrite;
            if (!CreatePipe(out inRead, out inWrite, IntPtr.Zero, 0) || !CreatePipe(out outRead, out outWrite, IntPtr.Zero, 0) || !CreatePipe(out errRead, out errWrite, IntPtr.Zero, 0))
                throw new Exception("CreatePipe failed: " + Marshal.GetLastWin32Error());
            inWrite.Dispose();
            SafeFileHandle[] ends = { inRead, outWrite, errWrite };
            IntPtr list = Marshal.AllocHGlobal(IntPtr.Size * ends.Length);
            for (int i = 0; i < ends.Length; i++)
            {
                if (!SetHandleInformation(ends[i], 1, 1)) // HANDLE_FLAG_INHERIT
                    throw new Exception("SetHandleInformation failed: " + Marshal.GetLastWin32Error());
                Marshal.WriteIntPtr(list, i * IntPtr.Size, ends[i].DangerousGetHandle());
            }

            STARTUPINFOEX si = new STARTUPINFOEX();
            si.StartupInfo.dwFlags = 0x100; // STARTF_USESTDHANDLES
            si.StartupInfo.hStdInput = inRead.DangerousGetHandle();
            si.StartupInfo.hStdOutput = outWrite.DangerousGetHandle();
            si.StartupInfo.hStdError = errWrite.DangerousGetHandle();
            // PROC_THREAD_ATTRIBUTE_HANDLE_LIST: the child inherits these three and none of this
            // process's own handles, which include its pipes to the agent.
            si.lpAttributeList = Attributes(0x00020002, list, IntPtr.Size * ends.Length);
            int pid;
            IntPtr process;
            try
            {
                process = Spawn(commandLine, cwd, env, 0x08000000, true, ref si, out pid); // CREATE_NO_WINDOW
            }
            finally
            {
                Marshal.FreeHGlobal(list);
                // Only the child holds these now, so the pumps see end of file once it and
                // whatever inherited them have exited.
                foreach (SafeFileHandle h in ends) h.Dispose();
            }

            session.SendText(READY, "{\"pid\":" + pid + "}");
            Thread outPump = Pump(outRead, OUT);
            Thread errPump = Pump(errRead, STDERR);
            Background(delegate ()
            {
                uint code = Wait(process);
                // A process the command left running may hold the pipes open: give the output two
                // seconds, then end the job, which closes them.
                if (!outPump.Join(2000) || !errPump.Join(200)) Kill();
                outPump.Join(2000);
                errPump.Join(2000);
                SendExit(code);
            });
        }
    }

    // ---------------- control ----------------
    //
    // Mode 3: mouse and keyboard input on the person's desktop, for a device that controls a
    // shared screen. Positions come as 1/65536 of the shared monitor. The person's own mouse goes
    // first: once it moved, input waits until it has been still for PersonMs. What is held is let
    // go when no frame came for SilentMs, and when this process is told to quit or loses its agent.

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
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct DISPLAY_DEVICE
    {
        public int cb;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string DeviceName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceString;
        public uint StateFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceID;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceKey;
    }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct DEVMODE
    {
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmDeviceName;
        public ushort dmSpecVersion, dmDriverVersion, dmSize, dmDriverExtra;
        public uint dmFields;
        public int dmPositionX, dmPositionY;
        public uint dmDisplayOrientation, dmDisplayFixedOutput;
        public short dmColor, dmDuplex, dmYResolution, dmTTOption, dmCollate;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmFormName;
        public ushort dmLogPixels;
        public uint dmBitsPerPel, dmPelsWidth, dmPelsHeight, dmDisplayFlags, dmDisplayFrequency;
        public uint dmICMMethod, dmICMIntent, dmMediaType, dmDitherType, dmReserved1, dmReserved2, dmPanningWidth, dmPanningHeight;
    }

    [DllImport("user32.dll")]
    static extern IntPtr SetThreadDpiAwarenessContext(IntPtr ctx);
    [DllImport("user32.dll")]
    static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")]
    static extern bool GetCursorPos(out POINT p);
    [DllImport("user32.dll", SetLastError = true)]
    static extern uint SendInput(uint n, INPUT[] inputs, int size);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern bool EnumDisplayDevicesW(string device, uint index, ref DISPLAY_DEVICE dd, uint flags);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern bool EnumDisplaySettingsExW(string device, int mode, ref DEVMODE dm, uint flags);
    [DllImport("user32.dll")]
    static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")]
    static extern IntPtr WindowFromPoint(POINT p);
    [DllImport("user32.dll")]
    static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")]
    static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll")]
    static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern bool GetUserObjectInformationW(IntPtr obj, int index, StringBuilder info, int bytes, out int needed);
    [DllImport("kernel32.dll")]
    static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("advapi32.dll")]
    static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll")]
    static extern bool GetTokenInformation(IntPtr token, int infoClass, IntPtr info, int size, out int needed);
    [DllImport("advapi32.dll")]
    static extern IntPtr GetSidSubAuthorityCount(IntPtr sid);
    [DllImport("advapi32.dll")]
    static extern IntPtr GetSidSubAuthority(IntPtr sid, uint index);

    class Control : Child
    {
        const int SilentMs = 1500, PersonMs = 1000, TickMs = 100, Near = 8;

        struct Monitor { public int Index, X, Y, W, H; public bool Main; }

        readonly object gate = new object();
        readonly List<uint> own = new List<uint>();
        readonly List<int> keys = new List<int>();
        readonly POINT[] puts = new POINT[4]; // where the pointer was last put; the cursor can lag behind the newest
        List<Monitor> monitors = new List<Monitor>();
        string monitorText = "", said = "";
        int putCount, buttons, on = -1, lastFrame, personAt, ownAt;
        bool person, ownHit, ended;
        POINT seen;
        uint levelPid;
        int levelOf, myLevel;

        /// <param name="pids">the processes whose windows take no press or key from here</param>
        public Control(Session session, List<string> pids) : base(session)
        {
            foreach (string p in pids) { uint id; if (uint.TryParse(p, out id)) own.Add(id); }
            // The pointer keeps up while a browser codes the screen on every core.
            try { System.Diagnostics.Process.GetCurrentProcess().PriorityClass = System.Diagnostics.ProcessPriorityClass.AboveNormal; } catch (System.ComponentModel.Win32Exception) { }
            Physical();
            myLevel = Level((uint)System.Diagnostics.Process.GetCurrentProcess().Id);
            GetCursorPos(out seen);
            Displays();
            session.SendText(READY, monitorText);
            Background(delegate ()
            {
                Physical();
                for (int n = 0; ; n++)
                {
                    lock (gate)
                    {
                        if (ended) return;
                        int t = Environment.TickCount;
                        if ((keys.Count > 0 || buttons != 0) && t - lastFrame > SilentMs) Release();
                        Look(t);
                        if (n % 20 == 0 && Displays()) session.SendText(SCREENS, monitorText);
                        string now = Blocked(t);
                        if (now != said) { said = now; session.SendText(STATUS, now); }
                    }
                    Thread.Sleep(TickMs);
                }
            });
        }

        // Per monitor aware (V2), for the calling thread: every position is in physical pixels.
        static void Physical() { try { SetThreadDpiAwarenessContext((IntPtr)(-4)); } catch (EntryPointNotFoundException) { } }

        // The numbers browsers give a shared screen (track label screen:<n>:0) are
        // EnumDisplayDevices indexes. EnumDisplaySettings gives physical pixels to any caller.
        bool Displays()
        {
            List<Monitor> list = new List<Monitor>();
            for (uint i = 0; i < 64; i++)
            {
                DISPLAY_DEVICE dd = new DISPLAY_DEVICE();
                dd.cb = Marshal.SizeOf(typeof(DISPLAY_DEVICE));
                if (!EnumDisplayDevicesW(null, i, ref dd, 0)) break;
                if ((dd.StateFlags & 1) == 0) continue; // DISPLAY_DEVICE_ACTIVE
                DEVMODE dm = new DEVMODE();
                dm.dmSize = (ushort)Marshal.SizeOf(typeof(DEVMODE));
                if (!EnumDisplaySettingsExW(dd.DeviceName, -1, ref dm, 0)) continue;
                Monitor m = new Monitor();
                m.Index = (int)i; m.X = dm.dmPositionX; m.Y = dm.dmPositionY; m.W = (int)dm.dmPelsWidth; m.H = (int)dm.dmPelsHeight;
                m.Main = (dd.StateFlags & 4) != 0;
                list.Add(m);
            }
            StringBuilder s = new StringBuilder("[");
            foreach (Monitor m in list)
            {
                if (s.Length > 1) s.Append(',');
                s.Append("{\"i\":" + m.Index + ",\"x\":" + m.X + ",\"y\":" + m.Y + ",\"w\":" + m.W + ",\"h\":" + m.H + ",\"main\":" + (m.Main ? "true" : "false") + "}");
            }
            string text = s.Append(']').ToString();
            if (text == monitorText) return false;
            monitors = list;
            monitorText = text;
            return true;
        }

        public override void Screen(int index)
        {
            lock (gate) { Release(); on = index; }
        }

        // Records of 6 bytes, numbers big-endian (encodeInput in src/p2p/term-core.mjs):
        //   1 pointer  buttons u8 (MouseEvent.buttons), x u16, y u16
        //   2 wheel    0, dx i16, dy i16 in 1/120 of a notch, positive right and down
        //   3 key      down u8, set-1 scan code u16 with 0xE000 for the E0 prefix, 0 u16
        //   4 text     0, UTF-16 unit u16, 0 u16
        public override void Input(byte[] b)
        {
            lock (gate)
            {
                int t = Environment.TickCount;
                lastFrame = t;
                Look(t);
                if (person && t - personAt < PersonMs) return;
                person = false;
                for (int o = 0; o + 6 <= b.Length; o += 6)
                {
                    int x = b[o + 2] << 8 | b[o + 3], y = b[o + 4] << 8 | b[o + 5];
                    if (b[o] == 1) Pointer(b[o + 1], x, y, t);
                    else if (b[o] == 2) Wheel((short)x, (short)y, t);
                    else if (b[o] == 3) Key(x, b[o + 1] == 1, t);
                    else if (b[o] == 4 && !OwnWindow(GetForegroundWindow(), t)) { Keyboard((ushort)x, 4); Keyboard((ushort)x, 4 | 2); }
                }
            }
        }

        // Notices that the cursor is somewhere this process did not put it.
        void Look(int t)
        {
            POINT p;
            if (!GetCursorPos(out p) || (p.X == seen.X && p.Y == seen.Y)) return;
            seen = p;
            for (int i = 0; i < puts.Length && i < putCount; i++)
                if (Math.Abs(p.X - puts[i].X) <= Near && Math.Abs(p.Y - puts[i].Y) <= Near) return;
            person = true;
            personAt = t;
            putCount = 0;
            Release();
        }

        void Pointer(int mask, int fx, int fy, int t)
        {
            int at = monitors.FindIndex(delegate (Monitor c) { return c.Index == on; });
            if (at < 0) return;
            Monitor m = monitors[at];
            POINT p = new POINT();
            p.X = m.X + (int)((long)fx * m.W >> 16);
            p.Y = m.Y + (int)((long)fy * m.H >> 16);
            mask &= 31;
            int down = mask & ~buttons, up = buttons & ~mask;
            if (down != 0 && OwnWindow(WindowFromPoint(p), t)) { mask &= ~down; down = 0; }
            // One array: Windows puts no other input between a move and its press.
            List<INPUT> list = new List<INPUT>();
            int vx = GetSystemMetrics(76), vy = GetSystemMetrics(77), vw = GetSystemMetrics(78), vh = GetSystemMetrics(79);
            // MOVE | ABSOLUTE | VIRTUALDESK, at the middle of the pixel.
            list.Add(Mouse(0x1 | 0x8000 | 0x4000, (int)(((p.X - vx) * 65536L + 32768) / vw), (int)(((p.Y - vy) * 65536L + 32768) / vh), 0));
            Press(list, up, false);
            Press(list, down, true);
            buttons = mask;
            puts[putCount % puts.Length] = p;
            putCount++;
            SendInput((uint)list.Count, list.ToArray(), Marshal.SizeOf(typeof(INPUT)));
        }

        // Main, secondary, middle, back, forward: the bits of MouseEvent.buttons.
        static void Press(List<INPUT> list, int mask, bool down)
        {
            uint[] flags = { 0x2, 0x8, 0x20, 0x80, 0x80 };
            for (int i = 0; i < 5; i++)
                if ((mask & (1 << i)) != 0) list.Add(Mouse(down ? flags[i] : flags[i] << 1, 0, 0, i == 3 ? 1 : i == 4 ? 2 : 0));
        }

        // In dwExtraInfo of every input sent from here ("urle"): the tray's Allow and the menu items that
        // let more in take no press that carries it (ByHand in scripts/term-tray.cs), should a window of
        // the tray not be among `own`.
        static readonly IntPtr Mark = (IntPtr)0x75726C65;

        static INPUT Mouse(uint flags, int dx, int dy, int data)
        {
            INPUT i = new INPUT();
            i.u.mi.dwFlags = flags; i.u.mi.dx = dx; i.u.mi.dy = dy; i.u.mi.mouseData = unchecked((uint)data);
            i.u.mi.dwExtraInfo = Mark;
            return i;
        }

        void Wheel(int dx, int dy, int t)
        {
            POINT p;
            if (!GetCursorPos(out p) || OwnWindow(WindowFromPoint(p), t)) return;
            List<INPUT> list = new List<INPUT>();
            if (dy != 0) list.Add(Mouse(0x800, 0, 0, -dy)); // WHEEL: positive is away from the person
            if (dx != 0) list.Add(Mouse(0x1000, 0, 0, dx));
            if (list.Count > 0) SendInput((uint)list.Count, list.ToArray(), Marshal.SizeOf(typeof(INPUT)));
        }

        void Key(int scan, bool down, int t)
        {
            bool held = keys.Contains(scan);
            if (down && OwnWindow(GetForegroundWindow(), t)) return;
            if (!down && !held) return;
            if (down && !held) keys.Add(scan);
            if (!down) keys.Remove(scan);
            Keyboard((ushort)(scan & 0xFF), 8u | ((scan & 0xFF00) == 0xE000 ? 1u : 0u) | (down ? 0u : 2u));
        }

        static void Keyboard(ushort scan, uint flags)
        {
            INPUT i = new INPUT();
            i.type = 1;
            i.u.ki.wScan = scan; i.u.ki.dwFlags = flags; i.u.ki.dwExtraInfo = Mark;
            SendInput(1, new INPUT[] { i }, Marshal.SizeOf(typeof(INPUT)));
        }

        void Release()
        {
            foreach (int scan in keys) Keyboard((ushort)(scan & 0xFF), 8u | 2u | ((scan & 0xFF00) == 0xE000 ? 1u : 0u));
            keys.Clear();
            List<INPUT> list = new List<INPUT>();
            Press(list, buttons, false);
            buttons = 0;
            if (list.Count > 0) SendInput((uint)list.Count, list.ToArray(), Marshal.SizeOf(typeof(INPUT)));
        }

        bool OwnWindow(IntPtr hwnd, int t)
        {
            uint pid;
            if (hwnd == IntPtr.Zero || GetWindowThreadProcessId(hwnd, out pid) == 0 || !own.Contains(pid)) return false;
            ownHit = true;
            ownAt = t;
            return true;
        }

        // Why input does nothing now: locked (the lock screen or a UAC prompt has the input
        // desktop), admin (the window in front or under the pointer runs at a higher integrity
        // level, and UIPI drops input for it without an error), own, person, or nothing.
        string Blocked(int t)
        {
            IntPtr d = OpenInputDesktop(0, false, 1);
            if (d == IntPtr.Zero) return "locked";
            StringBuilder name = new StringBuilder(64);
            int needed;
            bool named = GetUserObjectInformationW(d, 2, name, 128, out needed);
            CloseDesktop(d);
            if (named && name.ToString() != "Default") return "locked";
            if (Above(GetForegroundWindow()) || Above(WindowFromPoint(seen))) return "admin";
            if (ownHit && t - ownAt < 2000) return "own";
            ownHit = false;
            return person && t - personAt < PersonMs ? "person" : "";
        }

        bool Above(IntPtr hwnd)
        {
            uint pid;
            if (hwnd == IntPtr.Zero || GetWindowThreadProcessId(hwnd, out pid) == 0) return false;
            if (pid != levelPid) { levelOf = Level(pid); levelPid = pid; }
            return levelOf > myLevel;
        }

        // A process whose token this one may not read runs above it.
        static int Level(uint pid)
        {
            IntPtr process = OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
            if (process == IntPtr.Zero) return int.MaxValue;
            IntPtr token, info = Marshal.AllocHGlobal(256);
            try
            {
                if (!OpenProcessToken(process, 8, out token)) return int.MaxValue; // TOKEN_QUERY
                int needed;
                bool ok = GetTokenInformation(token, 25, info, 256, out needed); // TokenIntegrityLevel
                CloseHandle(token);
                if (!ok) return int.MaxValue;
                IntPtr sid = Marshal.ReadIntPtr(info);
                return Marshal.ReadInt32(GetSidSubAuthority(sid, (uint)Marshal.ReadByte(GetSidSubAuthorityCount(sid)) - 1));
            }
            finally
            {
                Marshal.FreeHGlobal(info);
                CloseHandle(process);
            }
        }

        public override void Kill()
        {
            lock (gate) { ended = true; Release(); }
        }
    }
}
