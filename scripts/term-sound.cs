// The sound of this computer for a screen shared from it, with some programs left out
// (scripts/term-sound.mjs decides which). Compiled at run time by Windows PowerShell as
// term-win.cs is, so C# 5 only, and it speaks the same frames: type u8, length u32 LE, payload.
//
//   in   CAPTURE mode u8 (0 the processes with their children, 1 everything but them), pids i32[]
//        OFF, NAME pid i32, OWNER port u16, QUIT
//   out  PCM 48 kHz stereo s16le in frames of 20 ms, empty once when it falls silent
//        PROCS lines "pid parent exe", SESSIONS lines "pid loud system", each when it changed
//        NAME pid i32, the program's name for people    OWNER port u16, pid i32 (0: none here)
//        UP a capture asked for runs    ERROR text: one could not start, or stopped
//
// Windows' process loopback (ActivateAudioInterfaceAsync on VAD\Process_Loopback, build 19041 and
// later) captures what one process and its children play, or everything but that. Several of the
// first kind are added up here.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class UrletcSound
{
    const int RATE = 48000, CH = 2, FRAME = RATE / 50;
    const byte QUIT = 4, CAPTURE = 5, OFF = 6, NAME = 7, OWNER = 8;
    const byte ERROR = 0x14, PCM = 0x21, PROCS = 0x22, SESSIONS = 0x23, NAMED = 0x24, OWNED = 0x25, UP = 0x26;

    // ---------------- frames ----------------

    static Stream stdout;
    static readonly object outLock = new object();

    static void Send(byte type, byte[] data, int count)
    {
        lock (outLock)
        {
            byte[] h = new byte[] { type, (byte)count, (byte)(count >> 8), (byte)(count >> 16), (byte)(count >> 24) };
            stdout.Write(h, 0, 5);
            if (count > 0) stdout.Write(data, 0, count);
            stdout.Flush();
        }
    }
    static void SendText(byte type, string s) { byte[] b = Encoding.UTF8.GetBytes(s); Send(type, b, b.Length); }

    static bool ReadExact(Stream s, byte[] buf, int n)
    {
        for (int o = 0; o < n;)
        {
            int r = s.Read(buf, o, n - o);
            if (r <= 0) return false;
            o += r;
        }
        return true;
    }

    static readonly Queue<byte[]> commands = new Queue<byte[]>(); // the type, then the payload
    static readonly AutoResetEvent wake = new AutoResetEvent(false);

    public static int Run()
    {
        Stream stdin = Console.OpenStandardInput();
        stdout = Console.OpenStandardOutput();
        try { Process.GetCurrentProcess().PriorityClass = ProcessPriorityClass.AboveNormal; } catch (System.ComponentModel.Win32Exception) { }
        byte[] magic = Encoding.ASCII.GetBytes("URLETC1\n");
        lock (outLock) { stdout.Write(magic, 0, magic.Length); stdout.Flush(); }
        // Core Audio is used from a multithreaded apartment; PowerShell's own thread is not in one.
        Thread t = new Thread(Work);
        t.IsBackground = true;
        t.SetApartmentState(ApartmentState.MTA);
        t.Start();
        byte[] head = new byte[5];
        while (ReadExact(stdin, head, 5))
        {
            int len = head[1] | (head[2] << 8) | (head[3] << 16) | (head[4] << 24);
            if (len < 0 || len > 65536) break;
            byte[] c = new byte[len + 1], b = new byte[len];
            if (!ReadExact(stdin, b, len) || head[0] == QUIT) break;
            c[0] = head[0];
            Buffer.BlockCopy(b, 0, c, 1, len);
            lock (commands) commands.Enqueue(c);
            wake.Set();
        }
        return 0;
    }

    static void Work()
    {
        Mix mix = null;
        string procs = "", sessions = "";
        for (long next = 0; ;)
        {
            byte[] c = null;
            lock (commands) if (commands.Count > 0) c = commands.Dequeue();
            try
            {
                if (c != null && c[0] == CAPTURE)
                {
                    int[] pids = new int[(c.Length - 2) / 4];
                    for (int i = 0; i < pids.Length; i++) pids[i] = BitConverter.ToInt32(c, 2 + i * 4);
                    // The new one is up before the old one goes, so the change is no gap. The old one
                    // goes too when there is no new one: it may have a program that is left out now.
                    Mix old = mix;
                    mix = null;
                    try { mix = new Mix(pids, c[1] == 1); }
                    finally { if (old != null) old.Stop(); }
                    Send(UP, null, 0);
                }
                else if (c != null && c[0] == OFF) { if (mix != null) mix.Stop(); mix = null; }
                else if (c != null && c[0] == NAME) Named(BitConverter.ToInt32(c, 1));
                else if (c != null && c[0] == OWNER)
                {
                    int port = BitConverter.ToUInt16(c, 1), pid = UdpOwner(port);
                    byte[] b = new byte[6];
                    BitConverter.GetBytes((ushort)port).CopyTo(b, 0);
                    BitConverter.GetBytes(pid != 0 && SameSession(pid) ? pid : 0).CopyTo(b, 2);
                    Send(OWNED, b, 6);
                    // The first lists may have come before anybody read them.
                    procs = sessions = "";
                    next = 0;
                }
                if (c != null) continue;
                if (Now() >= next)
                {
                    next = Now() + 5000000; // 0.5 s
                    Changed(PROCS, ProcessLines(), ref procs);
                    Changed(SESSIONS, SessionLines(), ref sessions);
                    if (mix != null && mix.Error != 0) { SendText(ERROR, "capture stopped 0x" + mix.Error.ToString("x8")); mix.Stop(); mix = null; }
                }
            }
            catch (IOException) { return; } // the agent is gone
            catch (Exception e) { SendText(ERROR, (e is COMException ? "" : e.GetType().Name + " ") + e.Message); }
            wake.WaitOne(100);
        }
    }

    static void Changed(byte type, string now, ref string said)
    {
        if (now == said) return;
        said = now;
        SendText(type, now);
    }

    // ---------------- Core Audio ----------------

    [StructLayout(LayoutKind.Sequential, Pack = 2)]
    struct WAVEFORMATEX { public ushort tag, channels; public uint rate, bytesPerSec; public ushort align, bits, extra; }

    [ComImport, Guid("72A22D78-CDE4-431D-B8CC-843A71199B6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IActivateOperation { void GetActivateResult(out int hr, [MarshalAs(UnmanagedType.IUnknown)] out object unk); }

    [ComImport, Guid("41D949AB-9862-444A-80F6-C261334DA5EB"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IActivateHandler { void ActivateCompleted(IActivateOperation op); }

    [ComImport, Guid("94EA2B94-E9CC-49E0-C0FF-EE64CA8F5B90"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAgileObject { }

    [ComImport, Guid("1CB9AD4C-DBFA-4C32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioClient
    {
        [PreserveSig] int Initialize(int mode, uint flags, long duration, long period, ref WAVEFORMATEX fmt, IntPtr session);
        [PreserveSig] int GetBufferSize(out uint frames);
        [PreserveSig] int GetStreamLatency(out long latency);
        [PreserveSig] int GetCurrentPadding(out uint frames);
        [PreserveSig] int IsFormatSupported(int mode, IntPtr fmt, IntPtr closest);
        [PreserveSig] int GetMixFormat(out IntPtr fmt);
        [PreserveSig] int GetDevicePeriod(out long def, out long min);
        [PreserveSig] int Start();
        [PreserveSig] int Stop();
        [PreserveSig] int Reset();
        [PreserveSig] int SetEventHandle(IntPtr h);
        [PreserveSig] int GetService([MarshalAs(UnmanagedType.LPStruct)] Guid iid, [MarshalAs(UnmanagedType.IUnknown)] out object service);
    }

    [ComImport, Guid("C8ADBD64-E71E-48A0-A4DE-185C395CD317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioCaptureClient
    {
        [PreserveSig] int GetBuffer(out IntPtr data, out uint frames, out uint flags, out ulong position, out ulong qpc);
        [PreserveSig] int ReleaseBuffer(uint frames);
        [PreserveSig] int GetNextPacketSize(out uint frames);
    }

    [DllImport("Mmdevapi.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
    static extern int ActivateAudioInterfaceAsync(string path, [MarshalAs(UnmanagedType.LPStruct)] Guid iid, IntPtr parameters, IActivateHandler handler, out IActivateOperation op);

    // Windows calls it from a thread of its own and refuses a handler that is not agile.
    sealed class Activated : IActivateHandler, IAgileObject
    {
        public readonly ManualResetEvent Done = new ManualResetEvent(false);
        public void ActivateCompleted(IActivateOperation op) { Done.Set(); }
    }

    static IAudioClient Activate(int pid, bool exclude)
    {
        // AUDIOCLIENT_ACTIVATION_PARAMS {PROCESS_LOOPBACK, pid, mode} as the blob of a PROPVARIANT.
        IntPtr blob = Marshal.AllocHGlobal(12), pv = Marshal.AllocHGlobal(24);
        try
        {
            Marshal.WriteInt32(blob, 0, 1);
            Marshal.WriteInt32(blob, 4, pid);
            Marshal.WriteInt32(blob, 8, exclude ? 1 : 0);
            for (int i = 0; i < 24; i += 4) Marshal.WriteInt32(pv, i, 0);
            Marshal.WriteInt16(pv, 0, 65); // VT_BLOB
            Marshal.WriteInt32(pv, 8, 12);
            Marshal.WriteIntPtr(pv, 8 + IntPtr.Size, blob);
            Activated handler = new Activated();
            IActivateOperation op;
            Check(ActivateAudioInterfaceAsync("VAD\\Process_Loopback", typeof(IAudioClient).GUID, pv, handler, out op), "activate");
            if (!handler.Done.WaitOne(5000)) throw new TimeoutException("activate");
            int hr; object unk;
            op.GetActivateResult(out hr, out unk);
            Check(hr, "activate result");
            GC.KeepAlive(handler);
            return (IAudioClient)unk;
        }
        finally { Marshal.FreeHGlobal(pv); Marshal.FreeHGlobal(blob); }
    }

    static void Check(int hr, string what)
    {
        if (hr < 0) throw new COMException(what + " 0x" + hr.ToString("x8"), hr);
    }

    // One capture on a thread of its own; `packet` gets interleaved samples and whether all are zero.
    sealed class Capture
    {
        readonly IAudioClient client; readonly IAudioCaptureClient reader;
        readonly AutoResetEvent ready = new AutoResetEvent(false);
        readonly Action<short[], int, bool> packet;
        readonly Thread thread;
        volatile bool stop;
        public int Error;

        public Capture(int pid, bool exclude, Action<short[], int, bool> packet)
        {
            this.packet = packet;
            client = Activate(pid, exclude);
            WAVEFORMATEX f = new WAVEFORMATEX();
            f.tag = 1; f.channels = CH; f.rate = RATE; f.bits = 16; f.align = CH * 2; f.bytesPerSec = RATE * CH * 2;
            // LOOPBACK | EVENTCALLBACK | AUTOCONVERTPCM | SRC_DEFAULT_QUALITY
            Check(client.Initialize(0, 0x00020000 | 0x00040000 | 0x80000000 | 0x08000000, 200000, 0, ref f, IntPtr.Zero), "initialize");
            Check(client.SetEventHandle(ready.SafeWaitHandle.DangerousGetHandle()), "event");
            object svc;
            Check(client.GetService(typeof(IAudioCaptureClient).GUID, out svc), "service");
            reader = (IAudioCaptureClient)svc;
            thread = new Thread(Loop);
            thread.IsBackground = true;
            thread.SetApartmentState(ApartmentState.MTA);
            thread.Start();
        }

        void Loop()
        {
            short[] buf = new short[RATE / 10 * CH];
            // Ahead of everything but the system's own audio, as Windows does for players.
            int task = 0;
            IntPtr boost = AvSetMmThreadCharacteristicsW("Audio", ref task);
            int hr = client.Start();
            if (hr < 0) { Error = hr; return; }
            while (!stop)
            {
                if (!ready.WaitOne(200)) continue;
                uint n;
                while (!stop && (hr = reader.GetNextPacketSize(out n)) >= 0 && n > 0)
                {
                    IntPtr data; uint frames, flags; ulong pos, qpc;
                    if ((hr = reader.GetBuffer(out data, out frames, out flags, out pos, out qpc)) < 0) break;
                    int len = (int)frames * CH;
                    if (buf.Length < len) buf = new short[len];
                    bool silent = (flags & 2) != 0;
                    if (silent) Array.Clear(buf, 0, len); else Marshal.Copy(data, buf, 0, len);
                    reader.ReleaseBuffer(frames);
                    packet(buf, (int)frames, silent);
                }
                if (hr < 0) { Error = hr; break; }
            }
            client.Stop();
            if (boost != IntPtr.Zero) AvRevertMmThreadCharacteristics(boost);
        }

        public void Stop()
        {
            stop = true; ready.Set(); thread.Join(1000);
            Marshal.ReleaseComObject(reader); Marshal.ReleaseComObject(client);
        }
    }

    [DllImport("avrt.dll", CharSet = CharSet.Unicode)] static extern IntPtr AvSetMmThreadCharacteristicsW(string task, ref int index);
    [DllImport("avrt.dll")] static extern bool AvRevertMmThreadCharacteristics(IntPtr h);

    // What some captures hear together, sent on. The first one is the clock, since every capture
    // delivers packets whether its program plays, is silent or is not there; the others wait for it
    // in a queue each, which starts to play with 20 ms in it.
    sealed class Mix
    {
        const int CAP = 1 << 15, MAX = RATE / 10; // frames a queue holds, and may lag behind
        const int QUIET = RATE; // frames of silence after which none is sent

        static readonly object gate = new object();
        static Mix current; // the one that is heard: a new one is, from its first packet on

        readonly List<Capture> captures = new List<Capture>();
        readonly short[][] queues;
        readonly long[] written, read;
        readonly bool[] playing;
        readonly int[] sum = new int[FRAME * CH];
        readonly byte[] frame = new byte[FRAME * CH * 2];
        readonly int hush;
        int filled, quiet;
        bool stopped;

        public int Error { get { foreach (Capture c in captures) if (c.Error != 0) return c.Error; return 0; } }

        public Mix(int[] pids, bool exclude)
        {
            // With no program to hear, this one, which plays nothing, is the clock.
            if (pids.Length == 0) pids = new int[] { exclude ? 4 : Process.GetCurrentProcess().Id };
            hush = pids.Length + 1;
            queues = new short[pids.Length][];
            written = new long[pids.Length]; read = new long[pids.Length]; playing = new bool[pids.Length];
            try
            {
                for (int i = pids.Length - 1; i >= 0; i--)
                {
                    int n = i;
                    if (n > 0) queues[n] = new short[CAP * CH];
                    captures.Add(n > 0
                        ? new Capture(pids[n], exclude, delegate (short[] s, int frames, bool silent) { Queue(n, s, frames); })
                        : new Capture(pids[0], exclude, Play));
                }
            }
            catch { Stop(); throw; }
        }

        void Queue(int n, short[] s, int frames)
        {
            lock (gate)
            {
                for (int i = 0; i < frames; i++)
                {
                    int at = (int)((written[n] + i) & (CAP - 1)) * CH;
                    queues[n][at] = s[i * CH]; queues[n][at + 1] = s[i * CH + 1];
                }
                written[n] += frames;
                if (written[n] - read[n] > MAX) read[n] = written[n] - FRAME;
            }
        }

        void Play(short[] s, int frames, bool silent)
        {
            lock (gate)
            {
                if (stopped) return;
                current = this;
                for (int i = 0; i < frames; i++)
                {
                    int l = s[i * CH], r = s[i * CH + 1];
                    for (int n = 1; n < queues.Length; n++)
                    {
                        long left = written[n] - read[n];
                        if (!playing[n] && left >= FRAME) playing[n] = true;
                        if (left == 0) playing[n] = false;
                        if (!playing[n]) continue;
                        int at = (int)(read[n]++ & (CAP - 1)) * CH;
                        l += queues[n][at]; r += queues[n][at + 1];
                    }
                    // Windows dithers what it converts, by one step in each capture.
                    quiet = Math.Abs(l) <= hush && Math.Abs(r) <= hush ? quiet + 1 : 0;
                    sum[filled * CH] = l; sum[filled * CH + 1] = r;
                    if (++filled < FRAME) continue;
                    filled = 0;
                    // Silence costs nothing: an empty frame says it began, and none follow.
                    if (quiet >= QUIET + FRAME) { quiet = QUIET + FRAME; continue; }
                    if (quiet >= QUIET) { Out(0); quiet = QUIET + FRAME; continue; }
                    for (int k = 0; k < sum.Length; k++)
                    {
                        int v = Math.Max(-32768, Math.Min(32767, sum[k]));
                        frame[k * 2] = (byte)v; frame[k * 2 + 1] = (byte)(v >> 8);
                    }
                    Out(frame.Length);
                }
            }
        }
        void Out(int bytes)
        {
            if (current != this) return;
            try { Send(PCM, frame, bytes); } catch (IOException) { }
        }

        public void Stop()
        {
            lock (gate) stopped = true;
            foreach (Capture c in captures) c.Stop();
        }
    }

    static long Now() { return (long)(Stopwatch.GetTimestamp() * (1e7 / Stopwatch.Frequency)); }

    // ---------------- who makes sound ----------------

    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    class MMDeviceEnumerator { }

    [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDeviceEnumerator { [PreserveSig] int EnumAudioEndpoints(int flow, int mask, out IMMDeviceCollection list); }

    [ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDeviceCollection { [PreserveSig] int GetCount(out uint n); [PreserveSig] int Item(uint i, out IMMDevice d); }

    [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDevice { [PreserveSig] int Activate([MarshalAs(UnmanagedType.LPStruct)] Guid iid, int ctx, IntPtr p, [MarshalAs(UnmanagedType.IUnknown)] out object o); }

    [ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioSessionManager2 { void a(); void b(); [PreserveSig] int GetSessionEnumerator(out IAudioSessionEnumerator e); }

    [ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioSessionEnumerator { [PreserveSig] int GetCount(out int n); [PreserveSig] int GetSession(int i, out IAudioSessionControl2 s); }

    [ComImport, Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioSessionControl2
    {
        [PreserveSig] int GetState(out int state);
        void c(); void d(); void e(); void f(); void g(); void h(); void i(); void j(); void k(); void l();
        [PreserveSig] int GetProcessId(out uint pid);
        [PreserveSig] int IsSystemSoundsSession();
    }

    [ComImport, Guid("C02216F6-8C67-4B5B-9D00-D008E73E0064"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioMeterInformation { [PreserveSig] int GetPeakValue(out float peak); }

    struct Session { public int Pid; public int State; public float Peak; public bool System; }

    // The sessions of every output, not the default one alone: a call often has its own headset.
    static List<Session> Sessions()
    {
        List<Session> all = new List<Session>();
        IMMDeviceEnumerator en = (IMMDeviceEnumerator)new MMDeviceEnumerator();
        IMMDeviceCollection devs; uint n;
        if (en.EnumAudioEndpoints(0, 1, out devs) < 0 || devs.GetCount(out n) < 0) return all;
        for (uint i = 0; i < n; i++)
        {
            IMMDevice d; object o; IAudioSessionEnumerator list; int count;
            if (devs.Item(i, out d) < 0 || d.Activate(typeof(IAudioSessionManager2).GUID, 23, IntPtr.Zero, out o) < 0) continue;
            if (((IAudioSessionManager2)o).GetSessionEnumerator(out list) < 0 || list.GetCount(out count) < 0) continue;
            for (int j = 0; j < count; j++)
            {
                IAudioSessionControl2 s; uint pid; Session x = new Session();
                if (list.GetSession(j, out s) < 0) continue;
                s.GetState(out x.State);
                x.System = s.IsSystemSoundsSession() == 0;
                if (s.GetProcessId(out pid) >= 0) x.Pid = (int)pid;
                IAudioMeterInformation m = s as IAudioMeterInformation;
                if (m != null) m.GetPeakValue(out x.Peak);
                all.Add(x);
                Marshal.ReleaseComObject(s);
            }
            Marshal.ReleaseComObject(list); Marshal.ReleaseComObject(o); Marshal.ReleaseComObject(d);
        }
        Marshal.ReleaseComObject(devs); Marshal.ReleaseComObject(en);
        return all;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct PROCESSENTRY32
    {
        public int size; public int usage; public int pid; public IntPtr heap; public int module; public int threads; public int parent; public int pri; public int flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string exe;
    }
    [DllImport("kernel32.dll")] static extern IntPtr CreateToolhelp32Snapshot(int flags, int pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32FirstW(IntPtr h, ref PROCESSENTRY32 e);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32NextW(IntPtr h, ref PROCESSENTRY32 e);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);

    [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(int access, bool inherit, int pid);
    [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr h, out long start, out long exit, out long kernel, out long user);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageNameW(IntPtr h, int flags, StringBuilder path, ref int length);
    [DllImport("kernel32.dll")] static extern bool ProcessIdToSessionId(int pid, out int session);

    static bool SameSession(int pid)
    {
        int a, b;
        return ProcessIdToSessionId(pid, out a) && ProcessIdToSessionId(Process.GetCurrentProcess().Id, out b) && a == b;
    }

    // When a process started, 0 when Windows does not say; kept while the process is there.
    static Dictionary<string, long> starts = new Dictionary<string, long>();
    static long Started(int pid)
    {
        IntPtr h = OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
        if (h == IntPtr.Zero) return 0;
        long start, a, b, c;
        bool ok = GetProcessTimes(h, out start, out a, out b, out c);
        CloseHandle(h);
        return ok ? start : 0;
    }

    // "pid parent exe" a line. A parent that started after its child is another process with the
    // number of the one that is gone: 0 then.
    static string ProcessLines()
    {
        List<PROCESSENTRY32> all = Processes();
        Dictionary<string, long> now = new Dictionary<string, long>();
        Dictionary<int, long> by = new Dictionary<int, long>();
        foreach (PROCESSENTRY32 p in all)
        {
            string key = p.pid + " " + p.parent + " " + p.exe;
            long t;
            if (!starts.TryGetValue(key, out t)) t = Started(p.pid);
            now[key] = by[p.pid] = t;
        }
        starts = now;
        StringBuilder s = new StringBuilder();
        foreach (PROCESSENTRY32 p in all)
        {
            long up;
            bool other = !by.TryGetValue(p.parent, out up) || (up != 0 && by[p.pid] != 0 && up > by[p.pid]);
            s.Append(p.pid).Append(' ').Append(other ? 0 : p.parent).Append(' ').Append(p.exe.ToLowerInvariant()).Append('\n');
        }
        return s.ToString();
    }

    // "pid loud system" a line; loud stays on for 2 s after the last sound.
    static readonly Dictionary<int, long> heard = new Dictionary<int, long>();
    static string SessionLines()
    {
        SortedDictionary<int, bool> all = new SortedDictionary<int, bool>();
        foreach (Session x in Sessions())
        {
            if (x.State == 2 || x.Pid == 0 && !x.System) continue; // expired
            if (x.State == 1 && x.Peak > 0.0001f) heard[x.Pid] = Now();
            all[x.Pid] = x.System;
        }
        StringBuilder s = new StringBuilder();
        foreach (KeyValuePair<int, bool> x in all)
        {
            long at;
            s.Append(x.Key).Append(heard.TryGetValue(x.Key, out at) && Now() - at < 20000000 ? " 1 " : " 0 ").Append(x.Value ? '1' : '0').Append('\n');
        }
        return s.ToString();
    }

    // What the program calls itself, as Task Manager shows it.
    static void Named(int pid)
    {
        string name = "";
        IntPtr h = OpenProcess(0x1000, false, pid);
        if (h != IntPtr.Zero)
        {
            StringBuilder path = new StringBuilder(1024);
            int n = 1024;
            if (QueryFullProcessImageNameW(h, 0, path, ref n))
                try { name = FileVersionInfo.GetVersionInfo(path.ToString()).FileDescription ?? ""; } catch (FileNotFoundException) { }
            CloseHandle(h);
        }
        byte[] text = Encoding.UTF8.GetBytes(name), b = new byte[4 + text.Length];
        BitConverter.GetBytes(pid).CopyTo(b, 0);
        text.CopyTo(b, 4);
        Send(NAMED, b, b.Length);
    }

    static List<PROCESSENTRY32> Processes()
    {
        List<PROCESSENTRY32> all = new List<PROCESSENTRY32>();
        IntPtr h = CreateToolhelp32Snapshot(2, 0);
        PROCESSENTRY32 e = new PROCESSENTRY32();
        e.size = Marshal.SizeOf(typeof(PROCESSENTRY32));
        for (bool ok = Process32FirstW(h, ref e); ok; ok = Process32NextW(h, ref e)) all.Add(e);
        CloseHandle(h);
        return all;
    }

    // ---------------- which process holds a UDP port ----------------

    [DllImport("iphlpapi.dll")] static extern int GetExtendedUdpTable(IntPtr table, ref int size, bool order, int family, int cls, int reserved);
    // The process that holds local UDP port `port`, or 0: the browser whose page this program is
    // connected to, from the port at the far end of the connection.
    static int UdpOwner(int port)
    {
        foreach (int family in new int[] { 2, 23 })
        {
            int size = 0;
            GetExtendedUdpTable(IntPtr.Zero, ref size, false, family, 1, 0);
            IntPtr t = Marshal.AllocHGlobal(size + 4096); size += 4096;
            try
            {
                if (GetExtendedUdpTable(t, ref size, false, family, 1, 0) != 0) continue;
                int rows = Marshal.ReadInt32(t), row = family == 2 ? 12 : 28, at = family == 2 ? 4 : 20;
                for (int i = 0; i < rows; i++)
                {
                    int p = Marshal.ReadInt32(t, 4 + i * row + at);
                    if ((((p & 0xff) << 8) | ((p >> 8) & 0xff)) == port) return Marshal.ReadInt32(t, 4 + i * row + at + 4);
                }
            }
            finally { Marshal.FreeHGlobal(t); }
        }
        return 0;
    }
}
