// 録画のプログラム（Recorder.cs）の Windows での試験に使う、文字を入力する窓。自動チェックの計算機だけで動かす
// （test/recorder-windows.test.js）。標準入力で指示を 1 行 1 件の JSON で受け取り、標準出力に結果を返す。
// 送る字は SendInput で、本物のキーボードと同じ道筋（監視しているプログラム → 手前の窓）を通る。
// C# 5 で書く（.NET Framework に付いている csc.exe で作るため）。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

public static class Win
{
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
    [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx, dy; public uint data, flags, time; public IntPtr extra; }
    [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort vk, scan; public uint flags, time; public IntPtr extra; }
    [StructLayout(LayoutKind.Explicit)] public struct UNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
    [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public UNION u; }
    [StructLayout(LayoutKind.Sequential)]
    public struct GUITHREADINFO { public int cbSize, flags; public IntPtr active, focus, capture, menuOwner, moveSize, caret; public RECT rcCaret; }
    public delegate void WinEventProc(IntPtr hook, uint ev, IntPtr hwnd, int obj, int child, uint thread, uint time);
    public delegate bool EnumProc(IntPtr hwnd, IntPtr l);

    [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint n, INPUT[] inputs, int size);
    [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint code, uint type);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hwnd, StringBuilder sb, int max);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hwnd, StringBuilder sb, int max);
    [DllImport("user32.dll")] public static extern bool GetGUIThreadInfo(uint thread, ref GUITHREADINFO info);
    [DllImport("user32.dll")] public static extern IntPtr SetWinEventHook(uint min, uint max, IntPtr mod, WinEventProc fn, uint pid, uint thread, uint flags);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc fn, IntPtr l);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out RECT r);
    [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
    [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll", SetLastError = true)] public static extern bool RegisterHotKey(IntPtr hwnd, int id, uint mod, uint vk);
    [DllImport("user32.dll")] public static extern bool UnregisterHotKey(IntPtr hwnd, int id);
    [DllImport("user32.dll", SetLastError = true)] public static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr h);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
    [DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr h);
    [DllImport("ntdll.dll")] public static extern int NtResumeProcess(IntPtr h);
}

public class InputWindow : Form
{
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    static readonly Stopwatch Clock = Stopwatch.StartNew();
    static StreamWriter output;
    static InputWindow window;

    readonly TextBox box = new TextBox();
    readonly object gate = new object();
    readonly List<Dictionary<string, object>> changes = new List<Dictionary<string, object>>(); // 手前の窓と入力先の変化
    readonly List<double> sentAt = new List<double>(), cameAt = new List<double>(); // 字を送った時刻と、届いた時刻
    readonly AutoResetEvent came = new AutoResetEvent(false);
    volatile int cameVk;
    volatile bool stopTyping;
    Win.WinEventProc onForeground; // 解放されないように持っておく
    IntPtr boxHandle;

    static double Now() { return Clock.Elapsed.TotalMilliseconds; }

    InputWindow()
    {
        Text = "CheckListMaker input test";
        StartPosition = FormStartPosition.Manual;
        Bounds = new Rectangle(20, 200, 560, 360);
        box.Multiline = true;
        box.MaxLength = 0;
        box.Dock = DockStyle.Fill;
        box.KeyDown += delegate(object s, KeyEventArgs e)
        {
            lock (gate) cameAt.Add(Now());
            cameVk = (int)e.KeyCode;
            came.Set();
        };
        box.LostFocus += delegate { Note("lostFocus", Win.GetForegroundWindow()); };
        Controls.Add(box);
    }

    protected override void OnShown(EventArgs e)
    {
        base.OnShown(e);
        boxHandle = box.Handle;
        onForeground = delegate(IntPtr hook, uint ev, IntPtr hwnd, int obj, int child, uint thread, uint time) { Note("foreground", hwnd); };
        Win.SetWinEventHook(3 /* EVENT_SYSTEM_FOREGROUND */, 3, IntPtr.Zero, onForeground, 0, 0, 0 /* OUTOFCONTEXT */);
        Thread reader = new Thread(ReadLoop);
        reader.IsBackground = true;
        reader.Start();
        Reply(Obj("ready", true));
    }

    void Note(string kind, IntPtr hwnd)
    {
        Dictionary<string, object> d = Describe(hwnd);
        d["kind"] = kind;
        d["ms"] = Math.Round(Now());
        lock (gate) changes.Add(d);
    }

    // ---- 指示の受け取り。1 件ごとに別のスレッドで行う（字を送っている間も、ほかの指示を受け取るため）
    static void ReadLoop()
    {
        TextReader input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
        string line;
        while ((line = input.ReadLine()) != null)
        {
            if (line.Trim().Length == 0) continue;
            Dictionary<string, object> cmd = (Dictionary<string, object>)Json.DeserializeObject(line);
            Thread t = new Thread(delegate()
            {
                Dictionary<string, object> r;
                try { r = window.Do((string)cmd["cmd"], cmd); }
                catch (Exception e) { r = Obj("error", e.GetType().Name + ": " + e.Message); }
                r["id"] = cmd["id"];
                Reply(r);
            });
            t.IsBackground = true;
            t.Start();
        }
        Environment.Exit(0); // 試験が終わった
    }

    static void Reply(Dictionary<string, object> d)
    {
        lock (Json) { output.Write(Json.Serialize(d) + "\n"); output.Flush(); }
    }

    static Dictionary<string, object> Obj(params object[] kv)
    {
        Dictionary<string, object> d = new Dictionary<string, object>();
        for (int i = 0; i + 1 < kv.Length; i += 2) d[(string)kv[i]] = kv[i + 1];
        return d;
    }

    static int Int(Dictionary<string, object> cmd, string k, int def)
    {
        object v;
        return cmd.TryGetValue(k, out v) && v != null ? Convert.ToInt32(v) : def;
    }

    static bool Bool(Dictionary<string, object> cmd, string k)
    {
        object v;
        return cmd.TryGetValue(k, out v) && v is bool && (bool)v;
    }

    Dictionary<string, object> Do(string name, Dictionary<string, object> cmd)
    {
        switch (name)
        {
            case "env": return Env();
            case "front": return Front();
            case "type": return Type(Convert.ToString(cmd["text"]), Int(cmd, "gap", 0), Bool(cmd, "loop"), Bool(cmd, "burst"));
            case "stopTyping": stopTyping = true; return Obj("ok", true);
            case "take": return Take(Int(cmd, "expect", 0));
            case "changes": return Changes();
            case "probe": return Probe((uint)Int(cmd, "pid", 0), Int(cmd, "times", 2));
            case "f9": return HotKeyFree(0x78);
            case "press": return Press((ushort)Int(cmd, "vk", 0));
            case "windows": return Obj("list", Windows((uint)Int(cmd, "pid", 0)));
            case "alive": return Obj("alive", Alive(Int(cmd, "pid", 0)));
        }
        throw new ArgumentException("unknown command: " + name);
    }

    // ---- 計算機の状態
    Dictionary<string, object> Env()
    {
        IntPtr desk = Win.OpenInputDesktop(0, false, 0x0100 /* DESKTOP_SWITCHDESKTOP */);
        int code = Marshal.GetLastWin32Error();
        if (desk != IntPtr.Zero) Win.CloseDesktop(desk);
        object limit = null;
        try { limit = Microsoft.Win32.Registry.GetValue(@"HKEY_CURRENT_USER\Control Panel\Desktop", "LowLevelHooksTimeout", null); }
        catch (Exception) { }
        Rectangle b = Screen.PrimaryScreen.Bounds;
        return Obj("session", Process.GetCurrentProcess().SessionId, "interactive", SystemInformation.UserInteractive, "desktop", desk != IntPtr.Zero,
            "desktopCode", code, "screen", b.Width + "x" + b.Height, "os", Environment.OSVersion.VersionString, "bits", IntPtr.Size * 8,
            "layout", InputLanguage.CurrentInputLanguage.Culture.Name, "hooksTimeout", limit == null ? null : limit.ToString(), "foreground", Describe(Win.GetForegroundWindow()));
    }

    static Dictionary<string, object> Describe(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero) return Obj("title", "", "cls", "", "pid", 0, "process", "", "self", false);
        StringBuilder t = new StringBuilder(256), c = new StringBuilder(256);
        Win.GetWindowText(hwnd, t, 256);
        Win.GetClassName(hwnd, c, 256);
        uint pid;
        Win.GetWindowThreadProcessId(hwnd, out pid);
        string name = "";
        try { name = Process.GetProcessById((int)pid).ProcessName; } catch (Exception) { }
        return Obj("title", t.ToString(), "cls", c.ToString(), "pid", (int)pid, "process", name, "self", pid == (uint)Process.GetCurrentProcess().Id);
    }

    static List<object> Windows(uint pid)
    {
        List<object> list = new List<object>();
        Win.EnumWindows(delegate(IntPtr h, IntPtr l)
        {
            uint p;
            Win.GetWindowThreadProcessId(h, out p);
            Win.RECT r;
            if ((pid != 0 && p != pid) || !Win.IsWindowVisible(h) || !Win.GetWindowRect(h, out r) || r.R - r.L < 2 || r.B - r.T < 2) return true;
            Dictionary<string, object> d = Describe(h);
            d["rect"] = r.L + "," + r.T + "," + (r.R - r.L) + "," + (r.B - r.T);
            list.Add(d);
            return true;
        }, IntPtr.Zero);
        return list;
    }

    static bool Alive(int pid)
    {
        try { using (Process p = Process.GetProcessById(pid)) return !p.HasExited; }
        catch (ArgumentException) { return false; }
    }

    // ---- 手前の窓と入力先
    bool HasFocus()
    {
        uint pid;
        IntPtr fg = Win.GetForegroundWindow();
        if (fg == IntPtr.Zero) return false;
        Win.GUITHREADINFO g = new Win.GUITHREADINFO();
        g.cbSize = Marshal.SizeOf(typeof(Win.GUITHREADINFO));
        return Win.GetGUIThreadInfo(Win.GetWindowThreadProcessId(fg, out pid), ref g) && g.focus == boxHandle;
    }

    bool WaitFocus(int ms)
    {
        double end = Now() + ms;
        while (Now() < end) { if (HasFocus()) return true; Thread.Sleep(20); }
        return HasFocus();
    }

    // 試験の窓を手前に出す。プログラムからできない時は、人と同じように窓を押す
    Dictionary<string, object> Front()
    {
        string how = "activate";
        Invoke(new Action(delegate { Activate(); Win.SetForegroundWindow(Handle); box.Focus(); }));
        Win.POINT p = new Win.POINT();
        Invoke(new Action(delegate { Point c = box.PointToScreen(new Point(box.Width / 2, box.Height / 2)); p.X = c.X; p.Y = c.Y; }));
        if (!WaitFocus(1000))
        {
            how = "click";
            Win.SetCursorPos(p.X, p.Y);
            Mouse(0, 0, 0x2 /* LEFTDOWN */);
            Mouse(0, 0, 0x4 /* LEFTUP */);
        }
        bool ok = WaitFocus(1500);
        Win.SetCursorPos(p.X, p.Y);
        return Obj("ok", ok, "how", how, "foreground", Describe(Win.GetForegroundWindow()), "under", Describe(Win.GetAncestor(Win.WindowFromPoint(p), 2)));
    }

    Dictionary<string, object> Changes()
    {
        List<object> list = new List<object>();
        lock (gate) { foreach (Dictionary<string, object> d in changes) list.Add(d); changes.Clear(); }
        return Obj("list", list, "focused", HasFocus(), "foreground", Describe(Win.GetForegroundWindow()));
    }

    // ---- 字を送る
    static Win.INPUT KeyInput(ushort vk, bool up)
    {
        Win.INPUT i = new Win.INPUT();
        i.type = 1;
        i.u.ki.vk = vk;
        i.u.ki.scan = (ushort)Win.MapVirtualKey(vk, 0);
        i.u.ki.flags = up ? 2u : 0u;
        return i;
    }

    static uint Send(params Win.INPUT[] list) { return Win.SendInput((uint)list.Length, list, Marshal.SizeOf(typeof(Win.INPUT))); }

    static uint Mouse(int dx, int dy, uint flags)
    {
        Win.INPUT i = new Win.INPUT();
        i.u.mi.dx = dx; i.u.mi.dy = dy; i.u.mi.flags = flags;
        return Send(i);
    }

    // text（小文字の英字と数字だけ）を送る。loop の時は、stopTyping まで繰り返す。burst の時は、すべてを 1 回で渡す
    Dictionary<string, object> Type(string text, int gap, bool loop, bool burst)
    {
        stopTyping = false;
        StringBuilder done = new StringBuilder();
        uint sent = 0;
        double start = Now();
        if (burst)
        {
            List<Win.INPUT> all = new List<Win.INPUT>();
            foreach (char c in text) { ushort vk = char.ToUpperInvariant(c); all.Add(KeyInput(vk, false)); all.Add(KeyInput(vk, true)); }
            sent = Send(all.ToArray());
            done.Append(text);
        }
        else
        {
            do
            {
                foreach (char c in text)
                {
                    if (loop && stopTyping) break;
                    ushort vk = char.ToUpperInvariant(c);
                    lock (gate) sentAt.Add(Now());
                    sent += Send(KeyInput(vk, false), KeyInput(vk, true));
                    done.Append(c);
                    if (gap > 0) Thread.Sleep(gap);
                }
            } while (loop && !stopTyping && done.Length < 20000);
        }
        return Obj("text", done.ToString(), "sent", (int)sent, "want", done.Length * 2, "ms", Math.Round(Now() - start));
    }

    // 届いた字を取り出して、窓を空にする。expect 字が届くか、1.5 秒増えなくなるまで待つ
    Dictionary<string, object> Take(int expect)
    {
        int last = -1;
        double quiet = Now();
        while (Now() - quiet < 1500)
        {
            int n = (int)Invoke(new Func<int>(delegate { return box.TextLength; }));
            if (n != last) { last = n; quiet = Now(); }
            if (n >= expect && Now() - quiet > 150) break;
            Thread.Sleep(20);
        }
        string text = (string)Invoke(new Func<string>(delegate { string s = box.Text; box.Clear(); return s; }));
        double max = -1, sum = 0;
        lock (gate)
        {
            // 1 字ずつ送った時だけ、送ってから届くまでの時間を数える
            if (sentAt.Count > 0 && sentAt.Count == cameAt.Count)
                for (int i = 0; i < sentAt.Count; i++) { double d = cameAt[i] - sentAt[i]; max = Math.Max(max, d); sum += d; }
            else sum = -1;
            if (sentAt.Count > 0) sum /= sentAt.Count;
            sentAt.Clear();
            cameAt.Clear();
        }
        return Obj("text", text, "maxMs", Math.Round(max, 1), "avgMs", Math.Round(sum, 1));
    }

    Dictionary<string, object> Press(ushort vk)
    {
        came.Reset();
        cameVk = 0;
        uint sent = Send(KeyInput(vk, false), KeyInput(vk, true));
        double end = Now() + 700;
        while (Now() < end && cameVk != vk) came.WaitOne(50);
        bool arrived = cameVk == vk;
        lock (gate) cameAt.Clear();
        return Obj("sent", (int)sent, "arrived", arrived);
    }

    // ほかのプログラムが F9 を登録しているか。登録してみて、できたらすぐに外す
    static Dictionary<string, object> HotKeyFree(uint vk)
    {
        bool ok = Win.RegisterHotKey(IntPtr.Zero, 77, 0x4000, vk);
        int code = Marshal.GetLastWin32Error();
        if (ok) Win.UnregisterHotKey(IntPtr.Zero, 77);
        return Obj("free", ok, "code", ok ? 0 : code);
    }

    // ---- 監視があるかを外から調べる。pid のプログラムを止めた状態で、キーとマウスを 1 つずつ送る。
    // 監視があれば、Windows は返事を LowLevelHooksTimeout（およそ 0.3 秒）まで待つため、届くのが遅れる。なければ、すぐに届く。
    // 監視は、返事のない回数が多いと Windows が外すため、回数は少なくする
    Dictionary<string, object> Probe(uint pid, int times)
    {
        IntPtr h = IntPtr.Zero;
        List<object> keys = new List<object>(), mouse = new List<object>();
        if (pid != 0)
        {
            h = Win.OpenProcess(0x0800 /* PROCESS_SUSPEND_RESUME */, false, pid);
            if (h == IntPtr.Zero) throw new InvalidOperationException("OpenProcess " + Marshal.GetLastWin32Error());
        }
        try
        {
            if (pid != 0)
            {
                int st = Win.NtSuspendProcess(h);
                if (st != 0) throw new InvalidOperationException("NtSuspendProcess 0x" + st.ToString("x"));
            }
            for (int i = 0; i < times; i++)
            {
                came.Reset();
                double t = Now();
                Send(KeyInput(0x5A /* Z */, false));
                keys.Add(came.WaitOne(3000) ? Math.Round(Now() - t, 1) : -1);
                Send(KeyInput(0x5A, true));
                Win.POINT a, b;
                Win.GetCursorPos(out a);
                t = Now();
                Mouse(i % 2 == 0 ? 9 : -9, 0, 0x1 /* MOVE */);
                do { Win.GetCursorPos(out b); if (a.X != b.X || a.Y != b.Y) break; Thread.Sleep(1); } while (Now() - t < 3000);
                mouse.Add(a.X != b.X || a.Y != b.Y ? Math.Round(Now() - t, 1) : -1);
            }
        }
        finally
        {
            if (h != IntPtr.Zero) { Win.NtResumeProcess(h); Win.CloseHandle(h); }
        }
        return Obj("keys", keys, "mouse", mouse);
    }

    [STAThread]
    public static void Main()
    {
        // 利用者のパソコンで誤って動かした時に、キーを送らないための歯止め
        if (Environment.GetEnvironmentVariable("GITHUB_ACTIONS") != "true" || Environment.GetEnvironmentVariable("CLM_WINDOWS_INPUT") != "1") Environment.Exit(3);
        output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
        window = new InputWindow();
        Application.Run(window);
    }
}
