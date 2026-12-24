// Recorder.cs - Claude edition capture helper (docs/spec-claude-edition-mcp.md chapter 11).
//
// The installed Claude edition page starts Windows PowerShell, which compiles this file (or loads the
// result it saved the last time, see launcherScript in recorder-page.js) and calls ClmRecorder.Program.Run.
// This program:
//   - shows the recording gadget (same items as gadget.html of the desktop edition),
//   - watches mouse clicks and keys with low-level hooks,
//   - captures the monitor at the moment of the press (before the click reaches the target app),
//   - resolves the UI element under the click / the focused element with UI Automation,
//   - draws the red frame / circle, cuts the zoom image and writes PNG files.
// The page decides what to record (same rules as main.js) and writes NNN.json / session.json.
//
// Protocol: one JSON object per line on stdin (commands) and stdout (events).
// Non-ASCII characters are written as \uXXXX so that the console code page does not matter.
// All Japanese text of the gadget comes from the page ("init" command): keep this file ASCII.
//
// Language: C# 5 (Windows PowerShell 5.1 Add-Type compiles with the .NET Framework compiler).
// Do not use string interpolation, ?., nameof, expression-bodied members or auto-property initializers.
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace ClmRecorder
{
    // ---------------------------------------------------------------- JSON helpers
    public static class Json
    {
        // ASCII-only JSON string literal.
        public static string Str(string s)
        {
            if (s == null) return "null";
            StringBuilder b = new StringBuilder(s.Length + 8);
            b.Append('"');
            foreach (char c in s)
            {
                if (c == '"') b.Append("\\\"");
                else if (c == '\\') b.Append("\\\\");
                else if (c == '\n') b.Append("\\n");
                else if (c == '\r') b.Append("\\r");
                else if (c == '\t') b.Append("\\t");
                else if (c < 0x20 || c > 0x7e) b.Append("\\u").Append(((int)c).ToString("x4"));
                else b.Append(c);
            }
            b.Append('"');
            return b.ToString();
        }

        public static string Bool(bool v) { return v ? "true" : "false"; }

        public static string Num(double v)
        {
            if (double.IsNaN(v) || double.IsInfinity(v)) return "null";
            return v.ToString("0.###", System.Globalization.CultureInfo.InvariantCulture);
        }

        static readonly JavaScriptSerializer Ser = new JavaScriptSerializer();

        public static Dictionary<string, object> Parse(string line)
        {
            object o = Ser.DeserializeObject(line);
            return o as Dictionary<string, object>;
        }

        public static string GetStr(Dictionary<string, object> d, string k)
        {
            object v;
            if (d == null || !d.TryGetValue(k, out v) || v == null) return null;
            return v as string ?? Convert.ToString(v, System.Globalization.CultureInfo.InvariantCulture);
        }

        public static bool GetBool(Dictionary<string, object> d, string k)
        {
            object v;
            if (d == null || !d.TryGetValue(k, out v) || v == null) return false;
            if (v is bool) return (bool)v;
            return false;
        }

        public static bool Has(Dictionary<string, object> d, string k)
        {
            object v;
            return d != null && d.TryGetValue(k, out v) && v != null;
        }

        public static double GetNum(Dictionary<string, object> d, string k, double def)
        {
            object v;
            if (d == null || !d.TryGetValue(k, out v) || v == null) return def;
            try { return Convert.ToDouble(v, System.Globalization.CultureInfo.InvariantCulture); }
            catch (Exception) { return def; }
        }

        public static Dictionary<string, object> GetObj(Dictionary<string, object> d, string k)
        {
            object v;
            if (d == null || !d.TryGetValue(k, out v)) return null;
            return v as Dictionary<string, object>;
        }

        public static double[] GetNums(Dictionary<string, object> d, string k)
        {
            object v;
            if (d == null || !d.TryGetValue(k, out v) || v == null) return null;
            object[] arr = v as object[];
            if (arr == null)
            {
                System.Collections.ArrayList al = v as System.Collections.ArrayList;
                if (al == null) return null;
                arr = al.ToArray();
            }
            double[] r = new double[arr.Length];
            for (int i = 0; i < arr.Length; i++)
                r[i] = Convert.ToDouble(arr[i], System.Globalization.CultureInfo.InvariantCulture);
            return r;
        }

        public static List<string> GetStrs(Dictionary<string, object> d, string k)
        {
            object v;
            List<string> r = new List<string>();
            if (d == null || !d.TryGetValue(k, out v) || v == null) return r;
            System.Collections.IEnumerable e = v as System.Collections.IEnumerable;
            if (e == null || v is string) return r;
            foreach (object o in e) r.Add(o == null ? "" : Convert.ToString(o));
            return r;
        }
    }

    // ---------------------------------------------------------------- stdout
    public static class Out
    {
        static readonly object Gate = new object();
        public static bool Silent; // self test

        public static void Line(string json)
        {
            if (Silent) return;
            lock (Gate)
            {
                try
                {
                    Console.Out.Write(json);
                    Console.Out.Write("\n");
                    Console.Out.Flush();
                }
                catch (Exception) { /* page is gone */ }
            }
        }
    }

    // ---------------------------------------------------------------- Win32
    public static class Native
    {
        public const int WH_KEYBOARD_LL = 13;
        public const int WH_MOUSE_LL = 14;
        public const int WM_KEYDOWN = 0x100, WM_KEYUP = 0x101, WM_SYSKEYDOWN = 0x104, WM_SYSKEYUP = 0x105;
        public const int WM_LBUTTONDOWN = 0x201, WM_LBUTTONUP = 0x202, WM_RBUTTONDOWN = 0x204, WM_RBUTTONUP = 0x205;
        public const int WM_MBUTTONDOWN = 0x207, WM_MBUTTONUP = 0x208;

        public delegate IntPtr HookProc(int nCode, IntPtr wParam, IntPtr lParam);

        [StructLayout(LayoutKind.Sequential)]
        public struct POINT { public int x; public int y; }

        [StructLayout(LayoutKind.Sequential)]
        public struct MSLLHOOKSTRUCT { public POINT pt; public uint mouseData; public uint flags; public uint time; public IntPtr extra; }

        [StructLayout(LayoutKind.Sequential)]
        public struct KBDLLHOOKSTRUCT { public uint vkCode; public uint scanCode; public uint flags; public uint time; public IntPtr extra; }

        [DllImport("user32.dll", SetLastError = true)]
        public static extern IntPtr SetWindowsHookEx(int idHook, HookProc fn, IntPtr hMod, uint threadId);
        [DllImport("user32.dll")]
        public static extern bool UnhookWindowsHookEx(IntPtr hhk);
        [DllImport("user32.dll")]
        public static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        public static extern IntPtr GetModuleHandle(string name);

        [DllImport("user32.dll")]
        public static extern IntPtr WindowFromPoint(POINT pt);
        [DllImport("user32.dll")]
        public static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
        [DllImport("user32.dll")]
        public static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")]
        public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetWindowText(IntPtr hwnd, StringBuilder sb, int max);
        [DllImport("user32.dll")]
        public static extern bool GetCursorPos(out POINT pt);
        [DllImport("user32.dll")]
        public static extern short GetAsyncKeyState(int vk);
        [DllImport("user32.dll")]
        public static extern uint GetDoubleClickTime();
        [DllImport("user32.dll")]
        public static extern int GetSystemMetrics(int index);
        [DllImport("user32.dll")]
        public static extern bool SetWindowDisplayAffinity(IntPtr hwnd, uint affinity);
        [DllImport("user32.dll")]
        public static extern bool ReleaseCapture();
        [DllImport("user32.dll")]
        public static extern IntPtr SendMessage(IntPtr hwnd, int msg, IntPtr w, IntPtr l);
        [DllImport("user32.dll")]
        public static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
        [DllImport("user32.dll")]
        public static extern bool SetProcessDPIAware();
        [DllImport("user32.dll")]
        public static extern IntPtr MonitorFromPoint(POINT pt, uint flags);
        [DllImport("shcore.dll")]
        public static extern int GetDpiForMonitor(IntPtr hmon, int type, out uint dpiX, out uint dpiY);

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct PROCESSENTRY32
        {
            public uint dwSize; public uint cntUsage; public uint th32ProcessID; public IntPtr th32DefaultHeapID;
            public uint th32ModuleID; public uint cntThreads; public uint th32ParentProcessID; public int pcPriClassBase;
            public uint dwFlags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile;
        }
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        public static extern bool Process32FirstW(IntPtr snap, ref PROCESSENTRY32 pe);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        public static extern bool Process32NextW(IntPtr snap, ref PROCESSENTRY32 pe);
        [DllImport("kernel32.dll")]
        public static extern bool CloseHandle(IntPtr h);

        [StructLayout(LayoutKind.Sequential)]
        public struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam; public IntPtr lParam; public uint time; public POINT pt; }
        [StructLayout(LayoutKind.Sequential)]
        public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
        [DllImport("user32.dll")]
        public static extern int GetMessage(out MSG msg, IntPtr hwnd, uint min, uint max);
        [DllImport("user32.dll")]
        public static extern bool TranslateMessage(ref MSG msg);
        [DllImport("user32.dll")]
        public static extern IntPtr DispatchMessage(ref MSG msg);
        [DllImport("user32.dll")]
        public static extern bool PostThreadMessage(uint threadId, int msg, IntPtr w, IntPtr l);
        [DllImport("kernel32.dll")]
        public static extern uint GetCurrentThreadId();

        // How this process was started: "none" (no console window), "hidden" (the caller asked to hide it) or "window"
        // (a console window was shown until -WindowStyle Hidden took effect, and may have taken the keyboard focus).
        [StructLayout(LayoutKind.Sequential)]
        public struct STARTUPINFO
        {
            public int cb; public IntPtr reserved, desktop, title; public int x, y, w, h, cx, cy, fill, flags;
            public short show, cbReserved2; public IntPtr reserved2, stdIn, stdOut, stdErr;
        }
        [DllImport("kernel32.dll")]
        public static extern void GetStartupInfoW(out STARTUPINFO info);
        [DllImport("kernel32.dll")]
        public static extern IntPtr GetConsoleWindow();
        public static string LaunchWindow()
        {
            try
            {
                if (GetConsoleWindow() == IntPtr.Zero) return "none";
                STARTUPINFO si;
                GetStartupInfoW(out si);
                return (si.flags & 1) != 0 && si.show == 0 ? "hidden" : "window"; // STARTF_USESHOWWINDOW, SW_HIDE
            }
            catch (Exception) { return ""; }
        }
        [DllImport("user32.dll")]
        public static extern bool GetLastInputInfo(ref LASTINPUTINFO info);
        [DllImport("user32.dll", EntryPoint = "GetWindowLongW")]
        public static extern int GetWindowLong(IntPtr hwnd, int index);
        [DllImport("user32.dll", EntryPoint = "SetWindowLongW")]
        public static extern int SetWindowLong(IntPtr hwnd, int index, int value);
        [DllImport("user32.dll")]
        public static extern bool ShowWindow(IntPtr hwnd, int cmd);
        [DllImport("user32.dll")]
        public static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int w, int h, uint flags);
        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool RegisterHotKey(IntPtr hwnd, int id, uint modifiers, uint vk);
        [DllImport("user32.dll")]
        public static extern bool UnregisterHotKey(IntPtr hwnd, int id);

        public static bool Down(int vk) { return (GetAsyncKeyState(vk) & 0x8000) != 0; }

        public static IntPtr RootOf(IntPtr hwnd)
        {
            if (hwnd == IntPtr.Zero) return IntPtr.Zero;
            IntPtr r = GetAncestor(hwnd, 2 /* GA_ROOT */);
            return r == IntPtr.Zero ? hwnd : r;
        }

        public static uint PidOf(IntPtr hwnd)
        {
            uint pid = 0;
            if (hwnd != IntPtr.Zero) GetWindowThreadProcessId(hwnd, out pid);
            return pid;
        }

        public static string TitleOf(IntPtr hwnd)
        {
            if (hwnd == IntPtr.Zero) return "";
            StringBuilder sb = new StringBuilder(512);
            return GetWindowText(hwnd, sb, 512) > 0 ? sb.ToString() : "";
        }

        public static double ScaleAt(int x, int y)
        {
            try
            {
                POINT p; p.x = x; p.y = y;
                IntPtr mon = MonitorFromPoint(p, 2 /* NEAREST */);
                uint dx, dy;
                if (GetDpiForMonitor(mon, 0 /* EFFECTIVE */, out dx, out dy) == 0 && dx > 0) return dx / 96.0;
            }
            catch (Exception) { }
            return 1.0;
        }

        // This process and the Claude app that started PowerShell: the parent processes that have the
        // same program name as the first one (Claude.exe), skipping a shell in between. The parents of
        // the Claude app (explorer.exe) are not ours: their windows are recorded.
        public static HashSet<uint> OwnPids()
        {
            HashSet<uint> set = new HashSet<uint>();
            uint self = (uint)Process.GetCurrentProcess().Id;
            set.Add(self);
            try
            {
                Dictionary<uint, uint> parent = new Dictionary<uint, uint>();
                Dictionary<uint, string> name = new Dictionary<uint, string>();
                IntPtr snap = CreateToolhelp32Snapshot(2 /* PROCESS */, 0);
                if (snap == IntPtr.Zero || snap == new IntPtr(-1)) return set;
                try
                {
                    PROCESSENTRY32 pe = new PROCESSENTRY32();
                    pe.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32));
                    if (Process32FirstW(snap, ref pe))
                    {
                        do
                        {
                            parent[pe.th32ProcessID] = pe.th32ParentProcessID;
                            name[pe.th32ProcessID] = (pe.szExeFile ?? "").ToLowerInvariant();
                        } while (Process32NextW(snap, ref pe));
                    }
                }
                finally { CloseHandle(snap); }
                uint cur;
                if (!parent.TryGetValue(self, out cur)) return set;
                for (int i = 0; i < 4 && name.ContainsKey(cur) && IsShell(name[cur]); i++)
                {
                    uint p;
                    if (!parent.TryGetValue(cur, out p) || p == 0) return set;
                    cur = p;
                }
                string app;
                if (!name.TryGetValue(cur, out app) || app == "explorer.exe" || IsShell(app)) return set;
                for (int i = 0; i < 8 && !set.Contains(cur); i++)
                {
                    string n;
                    if (!name.TryGetValue(cur, out n) || n != app) break;
                    set.Add(cur);
                    uint p;
                    if (!parent.TryGetValue(cur, out p) || p == 0) break;
                    cur = p;
                }
            }
            catch (Exception) { }
            return set;
        }

        static bool IsShell(string exe)
        {
            return exe == "cmd.exe" || exe == "conhost.exe" || exe == "powershell.exe" || exe == "pwsh.exe";
        }
    }

    // ---------------------------------------------------------------- frames and images
    public class Frame
    {
        public int Id;
        public Bitmap Image;
        public int OriginX, OriginY;
        public double Scale;
        public int AgeMs = -1; // ms from the picture to the input; -1: taken on the spot
        public string Src;     // "input": taken after the input was confirmed (AgeMs < 0); null otherwise

        public string ToJson()
        {
            return "{\"id\":" + Id + ",\"w\":" + Image.Width + ",\"h\":" + Image.Height +
                ",\"ox\":" + OriginX + ",\"oy\":" + OriginY + ",\"scale\":" + Json.Num(Scale) + ",\"age\":" + AgeMs +
                (Src != null ? ",\"src\":" + Json.Str(Src) : "") + "}";
        }
    }

    public static class Imaging
    {
        // The monitor that contains (x, y), as it is now.
        public static Frame Capture(int x, int y, int id)
        {
            Screen scr = Screen.FromPoint(new Point(x, y));
            Rectangle b = scr.Bounds;
            Bitmap bmp = new Bitmap(b.Width, b.Height, PixelFormat.Format32bppRgb);
            using (Graphics g = Graphics.FromImage(bmp))
            {
                g.CopyFromScreen(b.Left, b.Top, 0, 0, b.Size, CopyPixelOperation.SourceCopy);
            }
            Frame f = new Frame();
            f.Id = id;
            f.Image = bmp;
            f.OriginX = b.Left;
            f.OriginY = b.Top;
            f.Scale = Native.ScaleAt(x, y);
            return f;
        }

        public static Color ParseColor(string hex)
        {
            try
            {
                if (hex != null && hex.Length == 7 && hex[0] == '#')
                    return Color.FromArgb(Convert.ToInt32(hex.Substring(1, 2), 16),
                        Convert.ToInt32(hex.Substring(3, 2), 16), Convert.ToInt32(hex.Substring(5, 2), 16));
            }
            catch (Exception) { }
            return Color.FromArgb(0xef, 0x44, 0x44);
        }

        public static GraphicsPath RoundRect(float x, float y, float w, float h, float r)
        {
            GraphicsPath p = new GraphicsPath();
            float d = Math.Min(r * 2, Math.Min(w, h));
            if (d <= 0.5f) { p.AddRectangle(new RectangleF(x, y, w, h)); return p; }
            p.AddArc(x, y, d, d, 180, 90);
            p.AddArc(x + w - d, y, d, d, 270, 90);
            p.AddArc(x + w - d, y + h - d, d, d, 0, 90);
            p.AddArc(x, y + h - d, d, d, 90, 90);
            p.CloseFigure();
            return p;
        }

        // marker: { shape:'rect'|'circle', rect:[x,y,w,h] | x,y,radius, lineWidth, color, corner }
        public static Bitmap Render(Bitmap src, Dictionary<string, object> marker)
        {
            Bitmap dst = new Bitmap(src.Width, src.Height, PixelFormat.Format32bppRgb);
            using (Graphics g = Graphics.FromImage(dst))
            {
                g.DrawImageUnscaled(src, 0, 0);
                if (marker != null)
                {
                    g.SmoothingMode = SmoothingMode.AntiAlias;
                    float lw = (float)Json.GetNum(marker, "lineWidth", 4);
                    using (Pen pen = new Pen(ParseColor(Json.GetStr(marker, "color")), lw))
                    {
                        if (Json.GetStr(marker, "shape") == "rect")
                        {
                            double[] r = Json.GetNums(marker, "rect");
                            if (r != null && r.Length == 4)
                            {
                                float corner = (float)Json.GetNum(marker, "corner", 6);
                                using (GraphicsPath p = RoundRect((float)r[0], (float)r[1], (float)r[2], (float)r[3], corner))
                                    g.DrawPath(pen, p);
                            }
                        }
                        else
                        {
                            float cx = (float)Json.GetNum(marker, "x", 0);
                            float cy = (float)Json.GetNum(marker, "y", 0);
                            float rad = (float)Json.GetNum(marker, "radius", 20);
                            g.DrawEllipse(pen, cx - rad, cy - rad, rad * 2, rad * 2);
                        }
                    }
                }
            }
            return dst;
        }

        public static Bitmap Crop(Bitmap src, double[] r)
        {
            Rectangle rc = Rectangle.Intersect(new Rectangle((int)r[0], (int)r[1], (int)r[2], (int)r[3]),
                new Rectangle(0, 0, src.Width, src.Height));
            if (rc.Width < 1 || rc.Height < 1) return null;
            return src.Clone(rc, PixelFormat.Format32bppRgb);
        }

        // Thumbnail that fills w x h (object-fit: cover).
        public static Bitmap Cover(Bitmap src, int w, int h)
        {
            Bitmap t = new Bitmap(w, h, PixelFormat.Format32bppRgb);
            double scale = Math.Max((double)w / src.Width, (double)h / src.Height);
            double sw = w / scale, sh = h / scale;
            RectangleF s = new RectangleF((float)((src.Width - sw) / 2), (float)((src.Height - sh) / 2), (float)sw, (float)sh);
            using (Graphics g = Graphics.FromImage(t))
            {
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                g.DrawImage(src, new RectangleF(0, 0, w, h), s, GraphicsUnit.Pixel);
            }
            return t;
        }

        public static void SavePng(Bitmap bmp, string path)
        {
            string dir = Path.GetDirectoryName(path);
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
            string tmp = path + ".tmp";
            bmp.Save(tmp, ImageFormat.Png);
            if (File.Exists(path)) File.Delete(path);
            File.Move(tmp, path);
        }
    }

    // ---------------------------------------------------------------- UI Automation
    public static class Uia
    {
        static string Clean(string s) { return s ?? ""; }

        static string AppName(uint pid)
        {
            if (pid == 0) return "";
            try { return Process.GetProcessById((int)pid).ProcessName + ".exe"; }
            catch (Exception) { return ""; }
        }

        // Same fields as uia-host.js of the desktop edition (steptext.normalizeUia reads them).
        public static string Describe(System.Windows.Automation.AutomationElement el, IntPtr root, long t0, string error)
        {
            StringBuilder b = new StringBuilder();
            string title = Native.TitleOf(root);
            string app = AppName(Native.PidOf(root));
            bool ok = el != null;
            string name = "", typeName = "", localized = "", cls = "", fw = "", rect = "null";
            int typeId = 0;
            if (el != null)
            {
                try
                {
                    System.Windows.Automation.AutomationElement.AutomationElementInformation c = el.Current;
                    name = Clean(c.Name);
                    if (c.ControlType != null)
                    {
                        typeId = c.ControlType.Id;
                        typeName = Clean(c.ControlType.ProgrammaticName);
                        if (typeName.StartsWith("ControlType.")) typeName = typeName.Substring(12);
                    }
                    localized = Clean(c.LocalizedControlType);
                    cls = Clean(c.ClassName);
                    fw = Clean(c.FrameworkId);
                    System.Windows.Rect r = c.BoundingRectangle;
                    if (!r.IsEmpty && !double.IsInfinity(r.Width) && !double.IsInfinity(r.Height))
                        rect = "[" + Math.Round(r.X) + "," + Math.Round(r.Y) + "," + Math.Round(r.Width) + "," + Math.Round(r.Height) + "]";
                }
                catch (Exception e) { ok = false; error = e.Message; }
            }
            long elapsed = Environment.TickCount - t0;
            b.Append("\"ok\":").Append(Json.Bool(ok));
            b.Append(",\"name\":").Append(Json.Str(name));
            b.Append(",\"controlType\":").Append(typeId);
            b.Append(",\"controlTypeName\":").Append(Json.Str(typeName));
            b.Append(",\"localizedType\":").Append(Json.Str(localized));
            b.Append(",\"className\":").Append(Json.Str(cls));
            b.Append(",\"frameworkId\":").Append(Json.Str(fw));
            b.Append(",\"rect\":").Append(rect);
            b.Append(",\"windowTitle\":").Append(Json.Str(title));
            b.Append(",\"appName\":").Append(Json.Str(app));
            b.Append(",\"elapsedMs\":").Append(elapsed);
            b.Append(",\"error\":").Append(Json.Str(error ?? ""));
            return b.ToString();
        }

        public static void ResolveAt(int req, int x, int y, IntPtr root)
        {
            ThreadPool.QueueUserWorkItem(delegate (object _)
            {
                long t0 = Environment.TickCount;
                System.Windows.Automation.AutomationElement el = null;
                string err = null;
                try { el = System.Windows.Automation.AutomationElement.FromPoint(new System.Windows.Point(x, y)); }
                catch (Exception e) { err = e.Message; }
                string body;
                try { body = Describe(el, root, t0, err); }
                catch (Exception e) { body = "\"ok\":false,\"error\":" + Json.Str(e.Message); }
                Out.Line("{\"ev\":\"uia\",\"req\":" + req + "," + body + "}");
            });
        }

        public static void ResolveFocused(int req)
        {
            IntPtr root = Native.RootOf(Native.GetForegroundWindow());
            ThreadPool.QueueUserWorkItem(delegate (object _)
            {
                long t0 = Environment.TickCount;
                System.Windows.Automation.AutomationElement el = null;
                string err = null;
                try { el = System.Windows.Automation.AutomationElement.FocusedElement; }
                catch (Exception e) { err = e.Message; }
                string body;
                try { body = Describe(el, root, t0, err); }
                catch (Exception e) { body = "\"ok\":false,\"error\":" + Json.Str(e.Message); }
                Out.Line("{\"ev\":\"uia\",\"req\":" + req + "," + body + "}");
            });
        }
    }

    // ---------------------------------------------------------------- image worker
    // Frames are created on the UI thread (inside the hooks) and used and released here,
    // one command at a time, so that PNG encoding never blocks the hooks.
    public class Worker
    {
        readonly BlockingCollection<Action> queue = new BlockingCollection<Action>();
        readonly Dictionary<int, Frame> frames = new Dictionary<int, Frame>();
        readonly List<int> order = new List<int>();
        readonly object gate = new object();
        const int MaxFrames = 40;
        public Action<Bitmap> OnPreview; // called on this thread; the receiver marshals to the UI
        public Size PreviewSize = new Size(188, 118); // one cell of the gadget's preview grid (physical px)

        public Worker()
        {
            Thread t = new Thread(Loop);
            t.IsBackground = true;
            t.Name = "clm-image-worker";
            t.Start();
        }

        void Loop()
        {
            foreach (Action a in queue.GetConsumingEnumerable())
            {
                try { a(); } catch (Exception) { }
            }
        }

        public void Add(Frame f)
        {
            lock (gate)
            {
                frames[f.Id] = f;
                order.Add(f.Id);
                while (order.Count > MaxFrames)
                {
                    int old = order[0];
                    order.RemoveAt(0);
                    Frame of;
                    if (frames.TryGetValue(old, out of)) { frames.Remove(old); of.Image.Dispose(); }
                }
            }
        }

        Frame Get(int id)
        {
            lock (gate) { Frame f; return frames.TryGetValue(id, out f) ? f : null; }
        }

        public void Drop(int id)
        {
            queue.Add(delegate
            {
                lock (gate)
                {
                    Frame f;
                    if (frames.TryGetValue(id, out f)) { frames.Remove(id); order.Remove(id); f.Image.Dispose(); }
                }
            });
        }

        // save: { req, frame, path, marker|null, zoom:{rect,path}|null, preview, previewW, previewH }
        public void Save(Dictionary<string, object> cmd)
        {
            queue.Add(delegate
            {
                int req = (int)Json.GetNum(cmd, "req", 0);
                string zoomPath = null;
                try
                {
                    Frame f = Get((int)Json.GetNum(cmd, "frame", -1));
                    if (f == null) throw new InvalidOperationException("frame not found");
                    Dictionary<string, object> marker = Json.GetObj(cmd, "marker");
                    using (Bitmap img = Imaging.Render(f.Image, marker))
                    {
                        Imaging.SavePng(img, Json.GetStr(cmd, "path"));
                        Dictionary<string, object> zoom = Json.GetObj(cmd, "zoom");
                        if (zoom != null)
                        {
                            try
                            {
                                double[] r = Json.GetNums(zoom, "rect");
                                using (Bitmap z = r != null && r.Length == 4 ? Imaging.Crop(img, r) : null)
                                {
                                    if (z != null)
                                    {
                                        Imaging.SavePng(z, Json.GetStr(zoom, "path"));
                                        zoomPath = Json.GetStr(zoom, "path");
                                    }
                                }
                            }
                            catch (Exception) { zoomPath = null; }
                        }
                        if (Json.GetBool(cmd, "preview") && OnPreview != null)
                        {
                            int pw = (int)Json.GetNum(cmd, "previewW", PreviewSize.Width);
                            int ph = (int)Json.GetNum(cmd, "previewH", PreviewSize.Height);
                            OnPreview(Imaging.Cover(img, pw, ph));
                        }
                    }
                    Out.Line("{\"ev\":\"saved\",\"req\":" + req + ",\"ok\":true,\"zoom\":" + Json.Bool(zoomPath != null) + "}");
                }
                catch (Exception e)
                {
                    Out.Line("{\"ev\":\"saved\",\"req\":" + req + ",\"ok\":false,\"error\":" + Json.Str(e.Message) + "}");
                }
            });
        }
    }

    // ---------------------------------------------------------------- gadget
    // Owner-drawn, borderless, always on top. Same items as gadget.html.
    public class Gadget : Form
    {
        public Dictionary<string, string> L = new Dictionary<string, string>();
        public string Mode = "ready"; // ready | recording | paused
        public long ElapsedMs;
        public long StartTick;
        public int Count;
        public string SessionName = "";
        public bool MarkerOn = true, DragOn;
        public bool OnTop = true; // keep the gadget in front of other windows (docs/spec-gadget-always-on-top.md)
        public string Warn;
        public bool AllowClose;
        public Action<string, bool> OnButton; // id, on

        readonly double s;
        readonly List<Bitmap> previews = new List<Bitmap>();
        readonly System.Windows.Forms.Timer tick = new System.Windows.Forms.Timer();
        readonly ToolTip tip = new ToolTip();
        string hover = "", pressed = "";
        bool blinkOn = true;
        int flashUntil;
        int blinkCount;

        const int W = 320, H = 362, WarnH = 52;
        static readonly Color Bg = Color.FromArgb(22, 24, 30);
        static readonly Color Border = Color.FromArgb(52, 54, 62);
        static readonly Color Fg = Color.FromArgb(243, 244, 246);
        static readonly Color Sub = Color.FromArgb(203, 213, 225);
        static readonly Color Muted = Color.FromArgb(156, 163, 175);
        static readonly Color Red = Color.FromArgb(239, 68, 68), RedH = Color.FromArgb(220, 38, 38);
        static readonly Color Green = Color.FromArgb(22, 163, 74), GreenH = Color.FromArgb(21, 128, 61);
        static readonly Color Blue = Color.FromArgb(37, 99, 235), BlueH = Color.FromArgb(29, 78, 216);

        Font fSmall, fName, fTime, fCount, fOpt, fBtn, fBtnS, fKbd, fWarn;

        public Gadget(double scale)
        {
            s = scale <= 0 ? 1 : scale;
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.Manual; // in front: see CreateParams (setting TopMost would take the keyboard focus)
            DoubleBuffered = true;
            BackColor = Bg;
            KeyPreview = false;
            string face = PickFace("Yu Gothic UI", "Meiryo UI", "Meiryo");
            fSmall = new Font(face, P(12.8f), FontStyle.Regular, GraphicsUnit.Pixel);
            fName = new Font(face, P(12.8f), FontStyle.Regular, GraphicsUnit.Pixel);
            fTime = new Font("Segoe UI", P(24f), FontStyle.Bold, GraphicsUnit.Pixel);
            fCount = new Font(face, P(12.8f), FontStyle.Regular, GraphicsUnit.Pixel);
            fOpt = new Font(face, P(12f), FontStyle.Regular, GraphicsUnit.Pixel);
            fBtn = new Font(face, P(15f), FontStyle.Bold, GraphicsUnit.Pixel);
            fBtnS = new Font(face, P(13f), FontStyle.Bold, GraphicsUnit.Pixel);
            fKbd = new Font("Segoe UI", P(11f), FontStyle.Bold, GraphicsUnit.Pixel);
            fWarn = new Font(face, P(11.5f), FontStyle.Regular, GraphicsUnit.Pixel);
            Rectangle wa = Screen.PrimaryScreen.WorkingArea;
            Bounds = new Rectangle(wa.Right - I(340), wa.Top + I(24), I(W), I(H));
            ApplyRegion();
            tick.Interval = 250;
            tick.Tick += delegate
            {
                blinkCount++;
                if (blinkCount % 3 == 0) blinkOn = !blinkOn;
                Invalidate();
            };
            tick.Start();
        }

        float P(float v) { return (float)(v * s); }
        int I(double v) { return (int)Math.Round(v * s); }
        Rectangle R(int x, int y, int w, int h) { return new Rectangle(I(x), I(y), I(w), I(h)); }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                // in front: WS_EX_TOOLWINDOW (no taskbar button, no Alt+Tab). Not in front: WS_EX_APPWINDOW, so a hidden gadget can be brought back
                cp.ExStyle |= OnTop ? 0x80 | 0x8 /* WS_EX_TOPMOST */ : 0x40000;
                return cp;
            }
        }

        // It appears some time after the button was pressed. By then the user may be typing
        // in another window, so it never takes the keyboard focus on its own.
        protected override bool ShowWithoutActivation { get { return true; } }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            // Not in screenshots: WDA_EXCLUDEFROMCAPTURE (Windows 10 2004+), else WDA_MONITOR.
            try
            {
                if (!Native.SetWindowDisplayAffinity(Handle, 0x11)) Native.SetWindowDisplayAffinity(Handle, 0x01);
            }
            catch (Exception) { }
        }

        static string PickFace(params string[] names)
        {
            foreach (string n in names)
            {
                try
                {
                    using (FontFamily f = new FontFamily(n)) { if (f.Name == n) return n; }
                }
                catch { }
            }
            return SystemFonts.MessageBoxFont.Name;
        }

        void ApplyRegion()
        {
            using (GraphicsPath p = Imaging.RoundRect(0, 0, Width, Height, P(14)))
            {
                Region old = Region;
                Region = new Region(p);
                if (old != null) old.Dispose();
            }
        }

        // switch "keep in front". The taskbar button follows the window style only when the window is shown again
        public void SetOnTop(bool on)
        {
            OnTop = on;
            Text = T("title", "");
            if (!IsHandleCreated) return;
            int ex = Native.GetWindowLong(Handle, -20 /* GWL_EXSTYLE */);
            int next = on ? (ex | 0x80) & ~0x40000 : (ex & ~0x80) | 0x40000;
            if (next == ex) { PutInFront(on); return; }
            bool shown = Visible;
            if (shown) Native.ShowWindow(Handle, 0 /* SW_HIDE */);
            Native.SetWindowLong(Handle, -20, next);
            if (shown) Native.ShowWindow(Handle, 8 /* SW_SHOWNA */);
            PutInFront(on);
        }

        void PutInFront(bool on)
        {
            Native.SetWindowPos(Handle, new IntPtr(on ? -1 : -2), 0, 0, 0, 0, 0x13 /* SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE */);
        }

        public void SetWarn(string text)
        {
            Warn = text;
            int h = I(H + (string.IsNullOrEmpty(text) ? 0 : WarnH));
            if (Height < h) { Height = h; ApplyRegion(); }
            Invalidate();
        }

        public void AddPreview(Bitmap b)
        {
            previews.Insert(0, b);
            while (previews.Count > 6) { previews[previews.Count - 1].Dispose(); previews.RemoveAt(previews.Count - 1); }
            Invalidate();
        }

        public void Flash() { flashUntil = Environment.TickCount + 180; Invalidate(); }

        string T(string key, string def)
        {
            string v;
            return L.TryGetValue(key, out v) && v != null ? v : def;
        }

        long Elapsed()
        {
            long ms = ElapsedMs + (Mode == "recording" ? Environment.TickCount - StartTick : 0);
            return Math.Max(0, ms);
        }

        static string Fmt(long ms)
        {
            long total = ms / 1000;
            long h = total / 3600, m = (total % 3600) / 60, sec = total % 60;
            return h > 0 ? h + ":" + m.ToString("00") + ":" + sec.ToString("00") : m.ToString("00") + ":" + sec.ToString("00");
        }

        // ---- layout (logical px; same order as gadget.html)
        Rectangle CloseR { get { return R(W - 34, 8, 22, 22); } }
        Rectangle GridR { get { return R(14, 74, W - 28, 122); } }
        public Size CellSize { get { return Cell(0).Size; } }
        Rectangle Cell(int i)
        {
            int cw = (W - 28 - 8) / 3, ch = 58;
            int col = i % 3, row = i / 3;
            return R(14 + col * (cw + 4), 74 + row * (ch + 4), cw, ch);
        }
        Rectangle MarkerR { get { return R(14, 204, W - 28, 18); } }
        Rectangle DragR { get { return R(14, 226, W - 28, 18); } }
        Rectangle OnTopR { get { return R(14, 248, W - 28, 18); } }
        Rectangle ToggleR { get { return R(14, 274, W - 28, 36); } }
        Rectangle SnapR { get { return R(14, 316, (W - 28 - 6) / 2, 32); } }
        Rectangle FinishR { get { return R(14 + (W - 28 - 6) / 2 + 6, 316, (W - 28 - 6) / 2, 32); } }
        Rectangle WarnR { get { return R(14, 356, W - 28, WarnH - 8); } }

        string HitTest(Point p)
        {
            if (CloseR.Contains(p)) return "close";
            if (GridR.Contains(p)) return "openDir";
            if (MarkerR.Contains(p)) return "marker";
            if (DragR.Contains(p)) return "drag";
            if (OnTopR.Contains(p)) return "ontop";
            if (ToggleR.Contains(p)) return "toggle";
            if (SnapR.Contains(p)) return "snap";
            if (FinishR.Contains(p)) return Count > 0 ? "finish" : "";
            return "";
        }

        protected override void OnMouseMove(MouseEventArgs e)
        {
            base.OnMouseMove(e);
            string h = HitTest(e.Location);
            if (h != hover)
            {
                hover = h;
                Cursor = h == "" ? Cursors.Default : Cursors.Hand;
                string t = h == "" ? "" : T("tip_" + h, "");
                tip.SetToolTip(this, t);
                Invalidate();
            }
        }

        protected override void OnMouseLeave(EventArgs e)
        {
            base.OnMouseLeave(e);
            hover = "";
            Invalidate();
        }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            base.OnMouseDown(e);
            if (e.Button != MouseButtons.Left) return;
            string h = HitTest(e.Location);
            if (h == "")
            {
                // drag the gadget by any empty part (like -webkit-app-region: drag)
                Native.ReleaseCapture();
                Native.SendMessage(Handle, 0xA1 /* WM_NCLBUTTONDOWN */, new IntPtr(2) /* HTCAPTION */, IntPtr.Zero);
                return;
            }
            pressed = h;
            Invalidate();
        }

        protected override void OnMouseUp(MouseEventArgs e)
        {
            base.OnMouseUp(e);
            string h = HitTest(e.Location);
            string p = pressed;
            pressed = "";
            Invalidate();
            if (h == "" || h != p || OnButton == null) return;
            if (h == "marker") { MarkerOn = !MarkerOn; OnButton(h, MarkerOn); }
            else if (h == "drag") { DragOn = !DragOn; OnButton(h, DragOn); }
            else if (h == "ontop") { SetOnTop(!OnTop); OnButton(h, OnTop); }
            else OnButton(h, false);
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            // Alt+F4 and the like: ask the page (same as the close button).
            if (!AllowClose && e.CloseReason == CloseReason.UserClosing)
            {
                e.Cancel = true;
                if (OnButton != null) OnButton("close", false);
                return;
            }
            base.OnFormClosing(e);
        }

        static void Fill(Graphics g, Rectangle r, Color c, float radius)
        {
            using (GraphicsPath p = Imaging.RoundRect(r.X, r.Y, r.Width - 1, r.Height - 1, radius))
            using (SolidBrush b = new SolidBrush(c))
                g.FillPath(b, p);
        }

        static void Stroke(Graphics g, Rectangle r, Color c, float radius, float width)
        {
            using (GraphicsPath p = Imaging.RoundRect(r.X, r.Y, r.Width - 1, r.Height - 1, radius))
            using (Pen pen = new Pen(c, width))
                g.DrawPath(pen, p);
        }

        void DrawStr(Graphics g, string text, Font f, Rectangle r, Color c, TextFormatFlags flags)
        {
            TextRenderer.DrawText(g, text, f, r, c, flags | TextFormatFlags.NoPrefix);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.Clear(Bg);
            Stroke(g, new Rectangle(0, 0, Width, Height), Border, P(14), 1);

            // head: dot + label + name + close
            int x = I(14);
            if (Mode == "recording")
            {
                using (SolidBrush b = new SolidBrush(blinkOn ? Red : Color.FromArgb(100, Red)))
                    g.FillEllipse(b, x, I(15), I(10), I(10));
                x += I(16);
            }
            else if (Mode == "paused")
            {
                using (SolidBrush b = new SolidBrush(Muted)) g.FillRectangle(b, x, I(15), I(10), I(10));
                x += I(16);
            }
            string label = T("mode_" + Mode, Mode);
            Size ls = TextRenderer.MeasureText(g, label, fSmall, Size.Empty, TextFormatFlags.NoPadding);
            DrawStr(g, label, fSmall, new Rectangle(x, I(11), ls.Width + 2, I(18)), Sub, TextFormatFlags.NoPadding | TextFormatFlags.VerticalCenter);
            int nx = x + ls.Width + I(8);
            DrawStr(g, SessionName, fName, new Rectangle(nx, I(11), Math.Min(I(150), CloseR.Left - nx - I(4)), I(18)), Sub,
                TextFormatFlags.NoPadding | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis);
            DrawStr(g, "\u2715", fSmall, CloseR, hover == "close" ? Fg : Muted, TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter);

            // time + count
            string time = Fmt(Elapsed());
            Color tc = Mode == "ready" ? Muted : (Mode == "paused" ? Sub : Fg);
            Size ts = TextRenderer.MeasureText(g, time, fTime, Size.Empty, TextFormatFlags.NoPadding);
            DrawStr(g, time, fTime, new Rectangle(I(14), I(34), ts.Width + 4, I(34)), tc, TextFormatFlags.NoPadding | TextFormatFlags.VerticalCenter);
            DrawStr(g, Count + " " + T("countUnit", ""), fCount, new Rectangle(I(14) + ts.Width + I(10), I(44), I(120), I(20)), Muted,
                TextFormatFlags.NoPadding | TextFormatFlags.VerticalCenter);

            // previews (newest first, 3 x 2)
            for (int i = 0; i < 6; i++)
            {
                Rectangle c = Cell(i);
                Fill(g, c, Color.FromArgb(34, 36, 42), P(6));
                if (i < previews.Count)
                {
                    using (GraphicsPath p = Imaging.RoundRect(c.X, c.Y, c.Width - 1, c.Height - 1, P(6)))
                    {
                        Region keep = g.Clip;
                        g.SetClip(p);
                        g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                        g.DrawImage(previews[i], c);
                        g.Clip = keep;
                    }
                }
                Stroke(g, c, Color.FromArgb(56, 58, 66), P(6), 1);
            }

            // options
            DrawCheck(g, MarkerR, MarkerOn, T("marker", ""));
            DrawCheck(g, DragR, DragOn, T("drag", ""));
            DrawCheck(g, OnTopR, OnTop, T("ontop", ""));

            // toggle
            bool greenMode = Mode != "recording";
            Color tbg = greenMode ? (hover == "toggle" ? GreenH : Green) : (hover == "toggle" ? RedH : Red);
            Fill(g, ToggleR, tbg, P(9));
            DrawStr(g, T("toggle_" + Mode, ""), fBtn, ToggleR, Color.White, TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter);

            // snap (camera + label + key)
            bool flash = Environment.TickCount < flashUntil;
            Color sbg = flash ? Color.FromArgb(110, 112, 118) : (hover == "snap" ? Color.FromArgb(62, 64, 72) : Color.FromArgb(40, 42, 50));
            Fill(g, SnapR, sbg, P(9));
            Stroke(g, SnapR, Color.FromArgb(82, 84, 92), P(9), 1);
            string snapText = T("snap", "");
            string key = T("snapKey", "F9");
            Size st = TextRenderer.MeasureText(g, snapText, fBtnS, Size.Empty, TextFormatFlags.NoPadding);
            Size kt = TextRenderer.MeasureText(g, key, fKbd, Size.Empty, TextFormatFlags.NoPadding);
            int camW = I(16), gap = I(6), kw = kt.Width + I(10);
            int total = camW + gap + st.Width + gap + kw;
            int sx = SnapR.X + (SnapR.Width - total) / 2;
            int cy = SnapR.Y + SnapR.Height / 2;
            DrawCamera(g, new Rectangle(sx, cy - I(6), camW, I(12)));
            sx += camW + gap;
            DrawStr(g, snapText, fBtnS, new Rectangle(sx, SnapR.Y, st.Width + 2, SnapR.Height), Color.White,
                TextFormatFlags.NoPadding | TextFormatFlags.VerticalCenter);
            sx += st.Width + gap;
            Rectangle kr = new Rectangle(sx, cy - I(9), kw, I(18));
            Fill(g, kr, Color.FromArgb(229, 231, 235), P(4));
            using (Pen pen = new Pen(Color.FromArgb(156, 163, 175), P(2)))
                g.DrawLine(pen, kr.Left + P(2), kr.Bottom - P(1), kr.Right - P(3), kr.Bottom - P(1));
            DrawStr(g, key, fKbd, kr, Color.FromArgb(17, 24, 39), TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter);

            // finish
            bool canFinish = Count > 0;
            Color fbg = !canFinish ? Color.FromArgb(40, 42, 50) : (hover == "finish" ? BlueH : Blue);
            Fill(g, FinishR, fbg, P(9));
            DrawStr(g, T("finish", ""), fBtnS, FinishR, canFinish ? Color.White : Color.FromArgb(107, 114, 128),
                TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter);

            // warning
            if (!string.IsNullOrEmpty(Warn))
            {
                Rectangle wr = WarnR;
                Fill(g, wr, Color.FromArgb(70, 30, 34), P(8));
                Stroke(g, wr, Color.FromArgb(170, 60, 60), P(8), 1);
                Rectangle inner = Rectangle.Inflate(wr, -I(8), -I(5));
                DrawStr(g, "\u26a0 " + Warn, fWarn, inner, Color.FromArgb(252, 165, 165), TextFormatFlags.WordBreak | TextFormatFlags.Left);
            }
        }

        void DrawCheck(Graphics g, Rectangle r, bool on, string text)
        {
            Rectangle box = new Rectangle(r.X, r.Y + (r.Height - I(13)) / 2, I(13), I(13));
            if (on)
            {
                Fill(g, box, Red, P(3));
                using (Pen pen = new Pen(Color.White, P(2)))
                {
                    pen.StartCap = LineCap.Round; pen.EndCap = LineCap.Round;
                    g.DrawLines(pen, new PointF[] {
                        new PointF(box.X + P(3), box.Y + P(6.5f)),
                        new PointF(box.X + P(5.5f), box.Y + P(9)),
                        new PointF(box.X + P(10), box.Y + P(4)) });
                }
            }
            else
            {
                Fill(g, box, Color.FromArgb(40, 42, 50), P(3));
                Stroke(g, box, Muted, P(3), 1);
            }
            DrawStr(g, text, fOpt, new Rectangle(box.Right + I(6), r.Y, r.Width - box.Width - I(6), r.Height),
                hover == (r == MarkerR ? "marker" : r == DragR ? "drag" : "ontop") ? Fg : Sub, TextFormatFlags.NoPadding | TextFormatFlags.VerticalCenter);
        }

        void DrawCamera(Graphics g, Rectangle r)
        {
            using (Pen pen = new Pen(Color.White, P(1.6f)))
            {
                Rectangle body = new Rectangle(r.X, r.Y + I(2), r.Width, r.Height - I(2));
                using (GraphicsPath p = Imaging.RoundRect(body.X, body.Y, body.Width, body.Height, P(2)))
                    g.DrawPath(pen, p);
                g.DrawLine(pen, r.X + I(4), r.Y + I(2), r.X + I(6), r.Y);
                g.DrawLine(pen, r.X + I(6), r.Y, r.X + I(10), r.Y);
                g.DrawLine(pen, r.X + I(10), r.Y, r.X + I(12), r.Y + I(2));
                int d = I(6);
                g.DrawEllipse(pen, body.X + (body.Width - d) / 2, body.Y + (body.Height - d) / 2, d, d);
            }
        }
    }

    // ---------------------------------------------------------------- confirm dialog
    public class Confirm : Form
    {
        public int Answer = -1;

        public Confirm(string title, string message, string detail, List<string> buttons, double s)
        {
            Text = title;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false; MinimizeBox = false;
            ShowInTaskbar = false;
            TopMost = true;
            StartPosition = FormStartPosition.CenterScreen;
            Font f = new Font("Yu Gothic UI", (float)(13 * s), FontStyle.Regular, GraphicsUnit.Pixel);
            Font fb = new Font("Yu Gothic UI", (float)(14 * s), FontStyle.Bold, GraphicsUnit.Pixel);
            int W = (int)(440 * s), pad = (int)(16 * s);
            Label m = new Label();
            m.Font = fb; m.AutoSize = false; m.Text = message;
            m.SetBounds(pad, pad, W - pad * 2, (int)(44 * s));
            Label d = new Label();
            d.Font = f; d.AutoSize = false; d.Text = detail; d.ForeColor = Color.FromArgb(75, 85, 99);
            d.SetBounds(pad, pad + (int)(48 * s), W - pad * 2, (int)(64 * s));
            Controls.Add(m); Controls.Add(d);
            int bw = (int)(132 * s), bh = (int)(32 * s), by = pad + (int)(120 * s);
            int bx = W - pad - bw * buttons.Count - (int)(8 * s) * (buttons.Count - 1);
            for (int i = 0; i < buttons.Count; i++)
            {
                Button b = new Button();
                b.Text = buttons[i]; b.Font = f;
                b.SetBounds(bx + i * (bw + (int)(8 * s)), by, bw, bh);
                int idx = i;
                b.Click += delegate { Answer = idx; Close(); };
                Controls.Add(b);
                if (i == 0) AcceptButton = b;
                if (i == buttons.Count - 1) CancelButton = b;
            }
            ClientSize = new Size(W, by + bh + pad);
        }
    }

    // ---------------------------------------------------------------- program
    // ---------------------------------------------------------------- keys (same tables as keys.js)
    // The page classifies the keys with keys.js; the input timing below needs the same answer here.
    // test/recorder-claude.test.js compares the two for every scan code.
    public static class Keys
    {
        static readonly HashSet<int> Modifier = new HashSet<int>(new int[] { 29, 3613, 56, 3640, 42, 54, 3675, 3676 });
        static readonly HashSet<int> Typing = new HashSet<int>(new int[] {
            57, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11,
            30, 48, 46, 32, 18, 33, 34, 35, 23, 36, 37, 38, 50, 49, 24, 25, 16, 19, 31, 20, 22, 47, 17, 45, 21, 44,
            12, 13, 26, 27, 39, 40, 41, 43, 51, 52, 53,
            82, 79, 80, 81, 75, 76, 77, 71, 72, 73, 55, 78, 74, 83, 3637 });
        static readonly HashSet<int> Editing = new HashSet<int>(new int[] { 14, 3667, 57419, 57416, 57421, 57424, 3655, 3663, 3657, 3665, 3666 });
        static readonly HashSet<int> Enter = new HashSet<int>(new int[] { 28, 3612 });
        static readonly HashSet<int> Function = new HashSet<int>(new int[] { 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 87, 88 });
        const int Tab = 15;
        // the keys that have a label (KEY_LABELS): a shortcut with any other key is not recorded
        static readonly HashSet<int> Labeled = new HashSet<int>(new int[] {
            1, 14, 15, 28, 57, 58, 3612, 3657, 3665, 3663, 3655, 57419, 57416, 57421, 57424, 3666, 3667,
            2, 3, 4, 5, 6, 7, 8, 9, 10, 11,
            30, 48, 46, 32, 18, 33, 34, 35, 23, 36, 37, 38, 50, 49, 24, 25, 16, 19, 31, 20, 22, 47, 17, 45, 21, 44,
            12, 13, 26, 27, 39, 40, 41, 43, 51, 52, 53,
            82, 79, 80, 81, 75, 76, 77, 71, 72, 73, 55, 78, 74, 83, 3637,
            59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 87, 88 });
        static readonly int[] Letters = { 30, 48, 46, 32, 18, 33, 34, 35, 23, 36, 37, 38, 50, 49, 24, 25, 16, 19, 31, 20, 22, 47, 17, 45, 21, 44 };
        static readonly Dictionary<uint, int> VkFallback = new Dictionary<uint, int>();

        static Keys()
        {
            uint[] vks = { 0x08, 0x09, 0x0d, 0x1b, 0x20, 0x2e, 0x25, 0x26, 0x27, 0x28,
                0x70, 0x71, 0x72, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x7b };
            int[] codes = { 14, 15, 28, 1, 57, 3667, 57419, 57416, 57421, 57424,
                59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 87, 88 };
            for (int i = 0; i < vks.Length; i++) VkFallback[vks[i]] = codes[i];
        }

        // keycodeFromScan of keys.js: the libuiohook key code of a low-level hook key
        public static int FromScan(uint scan, bool extended, uint vk)
        {
            int sc = (int)(scan & 0xff);
            if (sc != 0)
            {
                if (!extended) return sc;
                bool arrow = sc == 0x48 || sc == 0x4b || sc == 0x4d || sc == 0x50;
                return (arrow ? 0xe000 : 0x0e00) | sc;
            }
            int code;
            if (VkFallback.TryGetValue(vk, out code)) return code;
            if (vk >= 0x41 && vk <= 0x5a) return Letters[vk - 0x41];
            if (vk >= 0x31 && vk <= 0x39) return (int)(vk - 0x31) + 2;
            if (vk == 0x30) return 11;
            return 0;
        }

        // classifyKeydown of keys.js: modifier, shortcut, enter, tab, typing, edit or other
        public static string Classify(int keycode, bool ctrl, bool alt, bool win)
        {
            if (Modifier.Contains(keycode)) return "modifier";
            if (ctrl || alt || win) return Labeled.Contains(keycode) ? "shortcut" : "other";
            if (Enter.Contains(keycode)) return "enter";
            if (Function.Contains(keycode)) return "shortcut";
            if (keycode == Tab) return "tab";
            if (Typing.Contains(keycode)) return "typing";
            if (Editing.Contains(keycode)) return "edit";
            return "other";
        }
    }

    // ---------------------------------------------------------------- the picture of an input
    // The picture taken before Enter (or Tab, a click) may not show the last character yet: over a
    // remote desktop the characters reach the screen late. The time from the first key to the first
    // change of the screen is taken as that delay, and the picture is the first one started that long
    // after the last key. Same rules as preclick-frames.js (docs/spec-preclick-capture.md, "input timing").
    public class Burst
    {
        public int T1, Tk;
        public bool HasBase, GaveUp;
        public int Lag = -1;          // ms; -1 until the screen changed
        public int[] Base;            // the pixels of the base picture (until the delay is known)
        public int BaseW, BaseH, BaseOx, BaseOy;
    }

    public static class InputTiming
    {
        public const int DenseIntervalMs = 30, DenseMinRestMs = 10, DenseHoldMs = 1000;
        public const int LagMaxMs = 500, WaitMaxMs = 500, CaretMaxWidth = 3, CaretMaxHeight = 200;
        public const int Pick = 0, Wait = 1, After = 2;
        public const int Same = 0, Caret = 1, Change = 2;

        public static Burst NewBurst(int tick)
        {
            Burst b = new Burst();
            b.T1 = tick;
            b.Tk = tick;
            return b;
        }

        public static void NoteKey(Burst b, int tick)
        {
            if (b != null && unchecked(tick - b.Tk) > 0) b.Tk = tick;
        }

        public static bool NeedsCompare(Burst b, int start, int ox, int oy, int w, int h)
        {
            if (b == null || !b.HasBase || b.Lag >= 0 || b.GaveUp) return false;
            return unchecked(start - b.T1) > 0 && ox == b.BaseOx && oy == b.BaseOy && w == b.BaseW && h == b.BaseH;
        }

        // A picture started after the first key: the first one that changed sets the delay.
        public static bool NoteFrame(Burst b, int start, int ox, int oy, int w, int h, int change)
        {
            if (!NeedsCompare(b, start, ox, oy, w, h)) return false;
            int d = unchecked(start - b.T1);
            if (d > LagMaxMs) { b.GaveUp = true; b.Base = null; return false; }
            if (change != Change) return false;
            b.Lag = d;
            b.Base = null;
            return true;
        }

        // Same, a caret (only a vertical line up to 3 px wide and 200 px high differs) or another change.
        public static int FrameChange(int[] a, int[] b, int w, int h)
        {
            if (a == null || b == null || a.Length != b.Length || w <= 0 || h <= 0 || a.Length < w * h) return Change;
            int y0 = 0, y1 = h - 1;
            while (y0 < h && RowSame(a, b, y0, w)) y0++;
            if (y0 == h) return Same;
            while (y1 > y0 && RowSame(a, b, y1, w)) y1--;
            if (y1 - y0 + 1 > CaretMaxHeight) return Change;
            int x0 = w, x1 = -1;
            for (int y = y0; y <= y1; y++)
            {
                int row = y * w;
                for (int x = 0; x < w; x++)
                {
                    if (((a[row + x] ^ b[row + x]) & 0x00ffffff) == 0) continue;
                    if (x < x0) x0 = x;
                    if (x > x1) x1 = x;
                    if (x1 - x0 + 1 > CaretMaxWidth) return Change;
                }
            }
            return x1 < 0 ? Same : Caret;
        }

        static bool RowSame(int[] a, int[] b, int y, int w)
        {
            int row = y * w;
            for (int x = 0; x < w; x++) if (((a[row + x] ^ b[row + x]) & 0x00ffffff) != 0) return false;
            return true;
        }

        // planInputShot of preclick-frames.js: Pick (as before), Wait (the delay is not known yet) or
        // After (the first picture started at or after "at").
        public static int Plan(Burst b, int te, int now, out int at)
        {
            at = 0;
            if (b == null || !b.HasBase || b.GaveUp) return Pick;
            if (b.Lag < 0) return unchecked(now - b.T1) >= LagMaxMs ? Pick : Wait;
            at = unchecked(b.Tk + b.Lag);
            if (unchecked(at - te) <= 0) return Pick;
            return After;
        }

        public static bool Expired(int te, int now)
        {
            return unchecked(now - te) >= WaitMaxMs;
        }

        public static int[] Pixels(Bitmap bmp)
        {
            int w = bmp.Width, h = bmp.Height;
            int[] px = new int[w * h];
            BitmapData d = bmp.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadOnly, PixelFormat.Format32bppRgb);
            try
            {
                for (int y = 0; y < h; y++) Marshal.Copy(new IntPtr(d.Scan0.ToInt64() + (long)y * d.Stride), px, y * w, w);
            }
            finally { bmp.UnlockBits(d); }
            return px;
        }
    }

    public static class Program
    {
        static Gadget gadget;
        static Confirm confirm;
        static Worker worker;
        static IntPtr mouseHook = IntPtr.Zero, keyHook = IntPtr.Zero;
        static Native.HookProc mouseProc, keyProc; // keep the delegates alive
        static volatile bool recording;
        static int frameSeq, reqSeq = 1000000; // page requests use small numbers; ours start high
        static HashSet<uint> ownPids;
        static readonly HashSet<uint> pressedKeys = new HashSet<uint>();
        static int lastDownButton, lastDownTime, lastDownX, lastDownY, clickCount;
        static bool dpiAware;
        static volatile bool exiting;

        // launch: what the launcher did until now, as JSON (null: unknown). It goes back to the page with "ready"
        // dir, name, file: the folder of the saved results, the start of their name for this source, and the one in use ("": none)
        public static void Run(string launch, string dir, string name, string file)
        {
            WarmUp(delegate { new JavaScriptSerializer().DeserializeObject("{}"); }); // for the first command ("init"), while the window is made
            try { dpiAware = Native.SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch (Exception) { }
            if (!dpiAware) { try { dpiAware = Native.SetProcessDPIAware(); } catch (Exception) { } }
            Application.EnableVisualStyles();
            ownPids = Native.OwnPids();
            worker = new Worker();
            Rectangle wa = Screen.PrimaryScreen.WorkingArea;
            gadget = new Gadget(Native.ScaleAt(wa.Left + 1, wa.Top + 1));
            gadget.OnButton = delegate (string id, bool on)
            {
                Out.Line("{\"ev\":\"button\",\"id\":" + Json.Str(id) + ",\"on\":" + Json.Bool(on) + "}");
            };
            worker.PreviewSize = gadget.CellSize;
            worker.OnPreview = delegate (Bitmap b)
            {
                try { gadget.BeginInvoke(new Action(delegate { gadget.AddPreview(b); })); }
                catch (Exception) { b.Dispose(); }
            };
            gadget.Load += delegate
            {
                StartInput();
                Thread reader = new Thread(ReadLoop);
                reader.IsBackground = true;
                reader.Start();
                Out.Line("{\"ev\":\"ready\",\"pictures\":" + Json.Str(Environment.GetFolderPath(Environment.SpecialFolder.MyPictures)) +
                    ",\"appData\":" + Json.Str(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData)) +
                    ",\"window\":" + Json.Str(Native.LaunchWindow()) + ",\"dpiAware\":" + Json.Bool(dpiAware) + ",\"pid\":" + Process.GetCurrentProcess().Id +
                    ",\"launch\":" + (launch ?? "null") + ",\"ms\":" + SinceStart() + "}");
                WarmUp(LoadUia); // for the first click
            };
            gadget.FormClosed += delegate { StopInput(); };
            Application.Run(gadget);
            StopInput();
            Out.Line("{\"ev\":\"exit\"}");
            CleanSaved(dir, name, file);
        }

        // Deletes the saved results that will not be used again (another source, another .NET, broken ones). One that another
        // window is using cannot be deleted: it stays until the next time. A "build-" file may belong to a compile that is running now
        public static void CleanSaved(string dir, string name, string file)
        {
            string[] all;
            try { all = Directory.GetFiles(dir); } catch (Exception) { return; }
            foreach (string f in all)
            {
                try
                {
                    string n = Path.GetFileName(f);
                    bool old = n.StartsWith("recorder-") ? (n.EndsWith(".dll") && f != file) || (n.EndsWith(".skip") && n != name + ".skip")
                        : n.StartsWith("build-") && n.EndsWith(".dll") && (DateTime.Now - File.GetLastWriteTime(f)).TotalDays > 1;
                    if (old) File.Delete(f);
                }
                catch (Exception) { }
            }
        }

        // Loads a part on another thread. A failure here is not an error: the part is loaded again when it is needed
        static void WarmUp(Action load)
        {
            ThreadPool.QueueUserWorkItem(delegate { try { load(); } catch (Exception) { } });
        }

        static void LoadUia() { typeof(System.Windows.Automation.AutomationElement).Assembly.GetName(); }

        // ms since this process (powershell.exe) was started
        static int SinceStart()
        {
            try { return (int)(DateTime.Now - Process.GetCurrentProcess().StartTime).TotalMilliseconds; }
            catch (Exception) { return -1; }
        }

        static void ReadLoop()
        {
            while (true)
            {
                string line;
                try { line = Console.In.ReadLine(); }
                catch (Exception) { line = null; }
                if (line == null)
                {
                    // the page is gone: stop watching the input first, then close
                    StopInput();
                    Post(delegate { Exit(); });
                    Thread.Sleep(5000);
                    Process.GetCurrentProcess().Kill(); // the window did not close
                    return;
                }
                Heard();
                if (line.Trim().Length == 0) continue;
                Dictionary<string, object> cmd;
                try { cmd = Json.Parse(line); }
                catch (Exception) { continue; }
                if (cmd == null) continue;
                string name = Json.GetStr(cmd, "cmd");
                // image commands go straight to the worker (in order); the rest to the UI thread
                if (name == "save") worker.Save(cmd);
                else if (name == "drop") worker.Drop((int)Json.GetNum(cmd, "frame", -1));
                else Post(delegate { Handle(cmd, name); });
            }
        }

        // The page sends a line at least every 30 seconds ("alive"). When nothing comes for 3 minutes, the page is
        // gone without closing the pipe: let go of the keyboard and the mouse until it speaks again.
        static int lastHeard = Environment.TickCount;
        static volatile bool resting;

        static void Heard()
        {
            lastHeard = Environment.TickCount;
            if (!resting) return;
            resting = false;
            Native.PostThreadMessage(hookThreadId, WM_APP_WAKE, IntPtr.Zero, IntPtr.Zero);
        }

        static void CheckSilence(int now)
        {
            if (resting || hookThreadId == 0 || unchecked(now - lastHeard) < SilenceMs) return;
            resting = true;
            Native.PostThreadMessage(hookThreadId, WM_APP_REST, IntPtr.Zero, IntPtr.Zero);
        }

        static void Post(Action a)
        {
            try { gadget.BeginInvoke(a); } catch (Exception) { }
        }

        static void Handle(Dictionary<string, object> cmd, string name)
        {
            try
            {
                switch (name)
                {
                    case "init":
                        Dictionary<string, object> labels = Json.GetObj(cmd, "labels");
                        if (labels != null) foreach (KeyValuePair<string, object> kv in labels) gadget.L[kv.Key] = Convert.ToString(kv.Value);
                        gadget.SessionName = Json.GetStr(cmd, "name") ?? "";
                        gadget.MarkerOn = Json.GetBool(cmd, "markerOn");
                        gadget.DragOn = Json.GetBool(cmd, "dragOn");
                        if (Json.Has(cmd, "onTop")) gadget.SetOnTop(Json.GetBool(cmd, "onTop"));
                        else gadget.SetOnTop(true); // sets the title for the taskbar
                        gadget.Count = (int)Json.GetNum(cmd, "count", 0);
                        gadget.Invalidate();
                        gadget.Update(); // draw the texts now
                        Out.Line("{\"ev\":\"shown\",\"ms\":" + SinceStart() + "}");
                        break;
                    case "state":
                        string mode = Json.GetStr(cmd, "mode");
                        if (mode != null) gadget.Mode = mode;
                        gadget.ElapsedMs = (long)Json.GetNum(cmd, "elapsedMs", gadget.ElapsedMs);
                        if (gadget.Mode == "recording") gadget.StartTick = Environment.TickCount - (long)Json.GetNum(cmd, "sinceStartMs", 0);
                        if (Json.Has(cmd, "count")) gadget.Count = (int)Json.GetNum(cmd, "count", gadget.Count);
                        gadget.Invalidate();
                        break;
                    case "record":
                        SetRecording(Json.GetBool(cmd, "on"));
                        break;
                    case "grab":
                        Grab(cmd);
                        break;
                    case "uiaFocus":
                        Uia.ResolveFocused((int)Json.GetNum(cmd, "req", 0));
                        break;
                    case "warn":
                        gadget.SetWarn(Json.GetStr(cmd, "message"));
                        break;
                    case "flash":
                        gadget.Flash();
                        break;
                    case "focus":
                        gadget.Activate();
                        break;
                    case "onTop":
                        gadget.SetOnTop(Json.GetBool(cmd, "on"));
                        gadget.Invalidate();
                        break;
                    case "confirm":
                        ShowConfirm(cmd);
                        break;
                    case "exit":
                        Exit();
                        break;
                }
            }
            catch (Exception e)
            {
                Out.Line("{\"ev\":\"log\",\"msg\":" + Json.Str(name + ": " + e.Message) + "}");
            }
        }

        static void Exit()
        {
            if (exiting) return;
            exiting = true;
            StopInput();
            if (confirm != null) { try { confirm.Close(); } catch (Exception) { } }
            gadget.AllowClose = true;
            gadget.Close();
        }

        static void ShowConfirm(Dictionary<string, object> cmd)
        {
            if (confirm != null) return;
            confirm = new Confirm(Json.GetStr(cmd, "title") ?? "", Json.GetStr(cmd, "message") ?? "",
                Json.GetStr(cmd, "detail") ?? "", Json.GetStrs(cmd, "buttons"), Native.ScaleAt(Cursor.Position.X, Cursor.Position.Y));
            try
            {
                if (!Native.SetWindowDisplayAffinity(confirm.Handle, 0x11)) Native.SetWindowDisplayAffinity(confirm.Handle, 0x01);
            }
            catch (Exception) { }
            confirmHandle = confirm.Handle;
            confirm.ShowDialog(gadget);
            confirmHandle = IntPtr.Zero;
            int answer = confirm.Answer;
            confirm.Dispose();
            confirm = null;
            Out.Line("{\"ev\":\"confirm\",\"answer\":" + answer + "}");
        }

        // A frame now at (x, y) or at the cursor.
        static void Grab(Dictionary<string, object> cmd)
        {
            int req = (int)Json.GetNum(cmd, "req", 0);
            int x, y;
            if (Json.Has(cmd, "x") && Json.Has(cmd, "y")) { x = (int)Json.GetNum(cmd, "x", 0); y = (int)Json.GetNum(cmd, "y", 0); }
            else { Native.POINT p; Native.GetCursorPos(out p); x = p.x; y = p.y; }
            string frame = "null", err = "";
            try
            {
                Frame f = Imaging.Capture(x, y, Interlocked.Increment(ref frameSeq));
                worker.Add(f);
                frame = f.ToJson();
            }
            catch (Exception e) { err = e.Message; }
            Out.Line("{\"ev\":\"grabbed\",\"req\":" + req + ",\"x\":" + x + ",\"y\":" + y + ",\"frame\":" + frame + ",\"error\":" + Json.Str(err) + "}");
        }

        static string CaptureJson(int x, int y)
        {
            try
            {
                Frame f = Imaging.Capture(x, y, Interlocked.Increment(ref frameSeq));
                worker.Add(f);
                return f.ToJson();
            }
            catch (Exception e)
            {
                Out.Line("{\"ev\":\"log\",\"msg\":" + Json.Str("capture: " + e.Message) + "}");
                return "null";
            }
        }

        // ---- own windows: the gadget, the confirm dialog, and the Claude app window when it is in front
        static bool IsOwnRoot(IntPtr root)
        {
            if (root == IntPtr.Zero) return false;
            if (gadget != null && root == gadgetHandle) return true;
            Confirm c = confirm;
            if (c != null && root == confirmHandle) return true;
            return false;
        }

        // fg: the foreground window when the hook saw the input (before the click changes it)
        static bool IsOwnAt(int x, int y, IntPtr fg, out IntPtr root)
        {
            Native.POINT p; p.x = x; p.y = y;
            root = Native.RootOf(Native.WindowFromPoint(p));
            if (IsOwnRoot(root)) return true;
            IntPtr f = Native.RootOf(fg);
            return root == f && ownPids.Contains(Native.PidOf(root));
        }

        static bool IsOwnFocus(IntPtr fg)
        {
            IntPtr f = Native.RootOf(fg);
            return IsOwnRoot(f) || ownPids.Contains(Native.PidOf(f));
        }

        // ---- input
        // Windows removes a low-level hook without telling, when its procedure takes too long
        // (LowLevelHooksTimeout, about 0.3 s). So the hooks only note the input and return; the input
        // thread does the rest, and the screen is taken by the ring thread every 0.1 s beforehand
        // (as the desktop edition does). The hooks live on their own thread with its own message loop,
        // so that the gadget's drawing and the confirm dialog cannot delay them.
        // A low-level hook stands in the way of every key and click of every app. So the hooks exist only
        // while recording; F9 is a hot key (as in the desktop edition), which costs the other apps nothing.
        class InputEvent
        {
            public bool Mouse, Reset, Snap;
            public int Msg, X, Y, Tick;
            public IntPtr Fg;
            public uint Vk, Scan, Flags;
            public bool Ctrl, Alt, Shift, Win;
        }

        class RingShot
        {
            public Frame F;
            public int Tick;   // started
            public int End;    // finished
            public int[] Px;   // pixels, read only while the delay of an input is measured
        }

        // An input that waits for its picture (see InputTiming). Only touched under ringGate.
        class InputWaiter
        {
            public int Req, Te, X, Y;
            public Burst B;
            public Frame Fallback; // the picture before the confirmation, kept in case the wait fails
        }

        static readonly BlockingCollection<InputEvent> inputs = new BlockingCollection<InputEvent>();
        static readonly List<RingShot> ring = new List<RingShot>();
        static readonly object ringGate = new object();
        static readonly AutoResetEvent ringWake = new AutoResetEvent(false);
        const int RingMax = 3, RingIntervalMs = 100, RingMaxAgeMs = 1500, BaseMaxAgeMs = 1000;
        static Burst burst;                                            // the input being typed (under ringGate)
        static readonly List<InputWaiter> inputWaiters = new List<InputWaiter>(); // under ringGate
        static int lastTyped;
        static bool typedEver;
        const int WM_QUIT = 0x12, WM_HOTKEY = 0x312, WM_APP_REHOOK = 0x8001, WM_APP_HOOK = 0x8002, WM_APP_UNHOOK = 0x8003, WM_APP_REST = 0x8004, WM_APP_WAKE = 0x8005;
        const int SilenceMs = 180000;
        const int SnapHotKey = 1;
        static uint hookThreadId;
        static volatile int lastMouseHookTick, lastKeyHookTick;
        static IntPtr gadgetHandle, confirmHandle;

        static void StartInput()
        {
            gadgetHandle = gadget.Handle;
            lastMouseHookTick = lastKeyHookTick = Environment.TickCount;
            Thread h = new Thread(HookLoop);
            h.IsBackground = true;
            h.Name = "clm-hooks";
            h.Priority = ThreadPriority.Highest; // the user's typing waits for the hooks
            h.Start();
            Thread i = new Thread(InputLoop);
            i.IsBackground = true;
            i.Name = "clm-input";
            i.Start();
            Thread r = new Thread(RingLoop);
            r.IsBackground = true;
            r.Name = "clm-ring";
            r.Start();
        }

        static void StopInput()
        {
            recording = false;
            if (hookThreadId != 0) Native.PostThreadMessage(hookThreadId, WM_QUIT, IntPtr.Zero, IntPtr.Zero);
            ringWake.Set();
        }

        static void HookLoop()
        {
            hookThreadId = Native.GetCurrentThreadId();
            // F9 alone takes one picture while the gadget is open; other apps do not get it
            hotKey = TakeHotKey();
            if (!hotKey) Out.Line("{\"ev\":\"hookError\",\"kind\":\"hotkey\",\"code\":" + Marshal.GetLastWin32Error() + "}");
            if (recording) InstallHooks(); // recording began before this thread was ready
            Native.MSG msg;
            while (!exiting && Native.GetMessage(out msg, IntPtr.Zero, 0, 0) > 0)
            {
                if (msg.hwnd == IntPtr.Zero && msg.message == WM_APP_REHOOK)
                {
                    Unhook();
                    if (recording && !resting) InstallHooks();
                    continue;
                }
                if (msg.hwnd == IntPtr.Zero && msg.message == WM_APP_HOOK) { if (recording && keyHook == IntPtr.Zero) InstallHooks(); continue; }
                if (msg.hwnd == IntPtr.Zero && msg.message == WM_APP_UNHOOK) { if (!recording) Unhook(); continue; }
                if (msg.hwnd == IntPtr.Zero && msg.message == WM_APP_REST) { if (resting) { Unhook(); DropHotKey(); } continue; }
                if (msg.hwnd == IntPtr.Zero && msg.message == WM_APP_WAKE)
                {
                    if (!hotKey) hotKey = TakeHotKey();
                    if (recording && keyHook == IntPtr.Zero) InstallHooks();
                    continue;
                }
                if (msg.hwnd == IntPtr.Zero && msg.message == WM_HOTKEY)
                {
                    InputEvent snap = new InputEvent();
                    snap.Snap = true;
                    try { inputs.Add(snap); } catch (Exception) { }
                    continue;
                }
                Native.TranslateMessage(ref msg);
                Native.DispatchMessage(ref msg);
            }
            Unhook();
            DropHotKey();
        }

        static bool hotKey;

        static bool TakeHotKey()
        {
            return Native.RegisterHotKey(IntPtr.Zero, SnapHotKey, 0x4000 /* MOD_NOREPEAT */, 0x78);
        }

        static void DropHotKey()
        {
            if (hotKey) Native.UnregisterHotKey(IntPtr.Zero, SnapHotKey);
            hotKey = false;
        }

        static void InstallHooks()
        {
            IntPtr mod = Native.GetModuleHandle(null);
            mouseProc = MouseProc;
            keyProc = KeyProc;
            lastMouseHookTick = lastKeyHookTick = Environment.TickCount;
            mouseHook = Native.SetWindowsHookEx(Native.WH_MOUSE_LL, mouseProc, mod, 0);
            if (mouseHook == IntPtr.Zero)
                Out.Line("{\"ev\":\"hookError\",\"kind\":\"mouse\",\"code\":" + Marshal.GetLastWin32Error() + "}");
            keyHook = Native.SetWindowsHookEx(Native.WH_KEYBOARD_LL, keyProc, mod, 0);
            if (keyHook == IntPtr.Zero)
                Out.Line("{\"ev\":\"hookError\",\"kind\":\"keyboard\",\"code\":" + Marshal.GetLastWin32Error() + "}");
        }

        static void Unhook()
        {
            if (mouseHook != IntPtr.Zero) { Native.UnhookWindowsHookEx(mouseHook); mouseHook = IntPtr.Zero; }
            if (keyHook != IntPtr.Zero) { Native.UnhookWindowsHookEx(keyHook); keyHook = IntPtr.Zero; }
        }

        static void SetRecording(bool on)
        {
            recording = on;
            if (hookThreadId != 0) Native.PostThreadMessage(hookThreadId, on ? WM_APP_HOOK : WM_APP_UNHOOK, IntPtr.Zero, IntPtr.Zero);
            if (!on)
            {
                // the page ends its input without a picture; the waiting ones get the picture before
                // their confirmation
                List<string> lines;
                lock (ringGate)
                {
                    burst = null;
                    lines = SettleInputs(true);
                }
                foreach (string l in lines) Out.Line(l);
            }
            InputEvent r = new InputEvent();
            r.Reset = true;
            try { inputs.Add(r); } catch (Exception) { }
            ringWake.Set();
        }

        static IntPtr MouseProc(int nCode, IntPtr wParam, IntPtr lParam)
        {
            if (nCode >= 0)
            {
                lastMouseHookTick = Environment.TickCount;
                if (recording)
                {
                    int msg = wParam.ToInt32();
                    if (msg == Native.WM_LBUTTONDOWN || msg == Native.WM_RBUTTONDOWN || msg == Native.WM_MBUTTONDOWN ||
                        msg == Native.WM_LBUTTONUP || msg == Native.WM_RBUTTONUP || msg == Native.WM_MBUTTONUP)
                    {
                        try
                        {
                            Native.MSLLHOOKSTRUCT m = (Native.MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(Native.MSLLHOOKSTRUCT));
                            InputEvent e = new InputEvent();
                            e.Mouse = true;
                            e.Msg = msg;
                            e.X = m.pt.x;
                            e.Y = m.pt.y;
                            e.Tick = Environment.TickCount;
                            e.Fg = Native.GetForegroundWindow();
                            inputs.Add(e);
                        }
                        catch (Exception) { }
                    }
                }
            }
            return Native.CallNextHookEx(IntPtr.Zero, nCode, wParam, lParam);
        }

        static IntPtr KeyProc(int nCode, IntPtr wParam, IntPtr lParam)
        {
            if (nCode >= 0)
            {
                lastKeyHookTick = Environment.TickCount;
                try
                {
                    int msg = wParam.ToInt32();
                    bool down = msg == Native.WM_KEYDOWN || msg == Native.WM_SYSKEYDOWN;
                    bool up = msg == Native.WM_KEYUP || msg == Native.WM_SYSKEYUP;
                    if (down || up)
                    {
                        Native.KBDLLHOOKSTRUCT k = (Native.KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(Native.KBDLLHOOKSTRUCT));
                        InputEvent e = new InputEvent();
                        e.Msg = down ? Native.WM_KEYDOWN : Native.WM_KEYUP;
                        e.Vk = k.vkCode;
                        e.Scan = k.scanCode;
                        e.Flags = k.flags;
                        e.Ctrl = Native.Down(0x11);
                        e.Alt = Native.Down(0x12) || (k.flags & 0x20) != 0;
                        e.Shift = Native.Down(0x10);
                        e.Win = Native.Down(0x5B) || Native.Down(0x5C);
                        // F9 alone is the hot key (see HookLoop)
                        bool snap = k.vkCode == 0x78 && !e.Ctrl && !e.Alt && !e.Shift && !e.Win;
                        if (!snap && recording)
                        {
                            Native.POINT p;
                            Native.GetCursorPos(out p);
                            e.X = p.x;
                            e.Y = p.y;
                            e.Tick = Environment.TickCount;
                            e.Fg = Native.GetForegroundWindow();
                            inputs.Add(e);
                        }
                    }
                }
                catch (Exception) { }
            }
            return Native.CallNextHookEx(IntPtr.Zero, nCode, wParam, lParam);
        }

        static void InputLoop()
        {
            foreach (InputEvent e in inputs.GetConsumingEnumerable())
            {
                try
                {
                    if (e.Reset) pressedKeys.Clear();
                    else if (e.Snap) OnSnapKey();
                    else if (e.Mouse) OnMouse(e);
                    else OnKey(e);
                }
                catch (Exception ex)
                {
                    Out.Line("{\"ev\":\"log\",\"msg\":" + Json.Str("input: " + ex.Message) + "}");
                }
            }
        }

        static void OnMouse(InputEvent e)
        {
            if (!recording) return;
            int msg = e.Msg;
            int button = 0;
            bool down = false;
            if (msg == Native.WM_LBUTTONDOWN) { button = 1; down = true; }
            else if (msg == Native.WM_RBUTTONDOWN) { button = 2; down = true; }
            else if (msg == Native.WM_MBUTTONDOWN) { button = 3; down = true; }
            else if (msg == Native.WM_LBUTTONUP) button = 1;
            else if (msg == Native.WM_RBUTTONUP) button = 2;
            else if (msg == Native.WM_MBUTTONUP) button = 3;
            if (button == 0) return;
            int x = e.X, y = e.Y;
            IntPtr root;
            bool own = IsOwnAt(x, y, e.Fg, out root);
            string frame = "null", uia = "null", inputWait = "null";
            InputWaiter iw = null;
            if (down)
            {
                // a click ends the input being typed (the page does the same)
                iw = CloseBurst(e.Tick, x, y);
                if (iw != null) inputWait = iw.Req.ToString();
                // click count (uiohook "clicks"): same button, within the double-click time and box
                int dt = unchecked(e.Tick - lastDownTime);
                int bx = Math.Max(1, Native.GetSystemMetrics(36 /* SM_CXDOUBLECLK */) / 2);
                int by = Math.Max(1, Native.GetSystemMetrics(37 /* SM_CYDOUBLECLK */) / 2);
                if (button == lastDownButton && dt >= 0 && dt <= Native.GetDoubleClickTime() &&
                    Math.Abs(x - lastDownX) <= bx && Math.Abs(y - lastDownY) <= by) clickCount++;
                else clickCount = 1;
                lastDownButton = button; lastDownTime = e.Tick; lastDownX = x; lastDownY = y;
                if ((button == 1 || button == 2) && !own)
                {
                    // the screen just before the click (taken by the ring thread)
                    frame = FrameBefore(x, y, e.Tick);
                    int req = Interlocked.Increment(ref reqSeq);
                    Uia.ResolveAt(req, x, y, root);
                    uia = req.ToString();
                }
                Out.Line("{\"ev\":\"down\",\"button\":" + button + ",\"x\":" + x + ",\"y\":" + y + ",\"clicks\":" + clickCount +
                    ",\"own\":" + Json.Bool(own) + ",\"frame\":" + frame + ",\"uiaReq\":" + uia + ",\"inputWait\":" + inputWait + "}");
                if (iw != null) AddInputWaiter(iw);
            }
            else
            {
                // the end of a drag: the page uses it only when "record drags" is on
                if (button == 1 && !own && gadget.DragOn)
                {
                    double dist = Math.Sqrt((double)(x - lastDownX) * (x - lastDownX) + (double)(y - lastDownY) * (y - lastDownY));
                    if (dist > 5)
                    {
                        frame = FrameBefore(x, y, e.Tick);
                        int req = Interlocked.Increment(ref reqSeq);
                        Uia.ResolveAt(req, x, y, root);
                        uia = req.ToString();
                    }
                }
                Out.Line("{\"ev\":\"up\",\"button\":" + button + ",\"x\":" + x + ",\"y\":" + y + ",\"clicks\":" + clickCount +
                    ",\"own\":" + Json.Bool(own) + ",\"frame\":" + frame + ",\"uiaReq\":" + uia + "}");
            }
        }

        static bool IsModifierVk(uint vk)
        {
            return vk == 0x10 || vk == 0x11 || vk == 0x12 || vk == 0xA0 || vk == 0xA1 || vk == 0xA2 || vk == 0xA3 ||
                vk == 0xA4 || vk == 0xA5 || vk == 0x5B || vk == 0x5C;
        }

        static void OnSnapKey()
        {
            lock (ringGate) burst = null; // the page ends the input without a picture
            Out.Line("{\"ev\":\"button\",\"id\":\"snap\",\"on\":false,\"key\":true}");
        }

        static void OnKey(InputEvent e)
        {
            bool down = e.Msg == Native.WM_KEYDOWN;
            uint vk = e.Vk;
            if (!down) { pressedKeys.Remove(vk); return; }
            if (!recording || pressedKeys.Contains(vk)) return;
            pressedKeys.Add(vk); // key repeat is ignored
            bool ext = (e.Flags & 0x01) != 0;
            bool own = IsOwnFocus(e.Fg);
            string frame = "null";
            bool important = e.Ctrl || e.Alt || e.Win || vk == 0x0D || vk == 0x09 || (vk >= 0x70 && vk <= 0x7B);
            if (!own && important && !IsModifierVk(vk)) frame = FrameBefore(e.X, e.Y, e.Tick);
            // the input being typed: the same classification as the page (keys.js)
            InputWaiter iw = null;
            if (!own)
            {
                string kind = Keys.Classify(Keys.FromScan(e.Scan, ext, vk), e.Ctrl, e.Alt, e.Win);
                if (kind == "typing") NoteTyped(e.Tick, true);
                else if (kind == "edit") NoteTyped(e.Tick, false);
                else if (kind == "tab" || kind == "enter" || kind == "shortcut") iw = CloseBurst(e.Tick, e.X, e.Y);
            }
            Out.Line("{\"ev\":\"key\",\"vk\":" + vk + ",\"scan\":" + e.Scan + ",\"ext\":" + Json.Bool(ext) +
                ",\"ctrl\":" + Json.Bool(e.Ctrl) + ",\"alt\":" + Json.Bool(e.Alt) + ",\"shift\":" + Json.Bool(e.Shift) +
                ",\"win\":" + Json.Bool(e.Win) + ",\"own\":" + Json.Bool(own) + ",\"x\":" + e.X + ",\"y\":" + e.Y +
                ",\"frame\":" + frame + ",\"inputWait\":" + (iw != null ? iw.Req.ToString() : "null") + "}");
            if (iw != null) AddInputWaiter(iw);
        }

        // ---- the picture of an input (InputTiming; docs/spec-preclick-capture.md, "input timing")
        // A typing key starts the input (or goes on with it); an editing key goes on with it.
        static void NoteTyped(int tick, bool typing)
        {
            bool wake = false;
            lock (ringGate)
            {
                if (!typing && burst == null) return;
                lastTyped = tick;
                typedEver = true;
                if (burst != null) { InputTiming.NoteKey(burst, tick); return; }
                burst = InputTiming.NewBurst(tick);
                RingShot b = BaseShot(tick);
                if (b != null)
                {
                    try
                    {
                        burst.Base = b.Px != null ? b.Px : InputTiming.Pixels(b.F.Image);
                        burst.HasBase = true;
                        burst.BaseW = b.F.Image.Width; burst.BaseH = b.F.Image.Height;
                        burst.BaseOx = b.F.OriginX; burst.BaseOy = b.F.OriginY;
                    }
                    catch (Exception) { burst.HasBase = false; burst.Base = null; }
                }
                // pictures taken since the key
                foreach (RingShot r in ring) Observe(burst, r);
                wake = true;
            }
            if (wake) ringWake.Set(); // take one now
        }

        // The newest ring picture finished before the first key (not older than 1 s). Under ringGate.
        static RingShot BaseShot(int t1)
        {
            RingShot best = null;
            foreach (RingShot r in ring)
            {
                int a = unchecked(t1 - r.End);
                if (a < 0 || a > BaseMaxAgeMs) continue;
                if (best == null || unchecked(r.End - best.End) > 0) best = r;
            }
            return best;
        }

        // Show a ring picture to an input that measures its delay. Under ringGate.
        static void Observe(Burst b, RingShot r)
        {
            Frame f = r.F;
            if (!InputTiming.NeedsCompare(b, r.Tick, f.OriginX, f.OriginY, f.Image.Width, f.Image.Height)) return;
            int change = InputTiming.Same;
            if (unchecked(r.Tick - b.T1) <= InputTiming.LagMaxMs)
            {
                try
                {
                    if (r.Px == null) r.Px = InputTiming.Pixels(f.Image);
                    change = InputTiming.FrameChange(b.Base, r.Px, f.Image.Width, f.Image.Height);
                }
                catch (Exception) { change = InputTiming.Same; }
            }
            InputTiming.NoteFrame(b, r.Tick, f.OriginX, f.OriginY, f.Image.Width, f.Image.Height, change);
        }

        // Enter, Tab, a shortcut or a click ends the input. When its picture has to wait, the event line
        // gets "inputWait" and the picture follows in an "inputFrame" line; null when the picture before
        // the event will do (as before).
        static InputWaiter CloseBurst(int te, int x, int y)
        {
            lock (ringGate)
            {
                Burst b = burst;
                burst = null;
                if (b == null) return null;
                int at;
                if (InputTiming.Plan(b, te, Environment.TickCount, out at) == InputTiming.Pick) return null;
                InputWaiter w = new InputWaiter();
                w.Req = Interlocked.Increment(ref reqSeq);
                w.Te = te; w.X = x; w.Y = y; w.B = b;
                RingShot s = ShotBefore(x, y, te);
                if (s != null)
                {
                    w.Fallback = CloneShot(s);
                    w.Fallback.AgeMs = unchecked(te - s.Tick);
                }
                return w;
            }
        }

        // after the event line is out (the "inputFrame" line must come after it)
        static void AddInputWaiter(InputWaiter w)
        {
            List<string> lines;
            lock (ringGate)
            {
                inputWaiters.Add(w);
                lines = SettleInputs(false);
            }
            foreach (string l in lines) Out.Line(l);
            ringWake.Set();
        }

        // The waiting inputs whose picture is decided; their lines. Under ringGate.
        static List<string> SettleInputs(bool all)
        {
            List<string> lines = new List<string>();
            int now = Environment.TickCount;
            for (int i = 0; i < inputWaiters.Count; i++)
            {
                InputWaiter w = inputWaiters[i];
                int at;
                int plan = InputTiming.Plan(w.B, w.Te, now, out at);
                Frame result = null;
                bool done = false;
                if (plan == InputTiming.After && !all)
                {
                    RingShot s = ShotFrom(at, w.X, w.Y);
                    if (s != null)
                    {
                        result = CloneShot(s);
                        result.AgeMs = unchecked(w.Te - s.Tick); // negative: after the confirmation
                        result.Src = "input";
                        done = true;
                    }
                }
                if (!done && (all || plan == InputTiming.Pick || InputTiming.Expired(w.Te, now)))
                {
                    result = w.Fallback;
                    w.Fallback = null;
                    done = true;
                }
                if (!done) continue;
                if (w.Fallback != null) { w.Fallback.Image.Dispose(); w.Fallback = null; }
                string json = "null";
                if (result != null)
                {
                    result.Id = Interlocked.Increment(ref frameSeq);
                    worker.Add(result);
                    json = result.ToJson();
                }
                lines.Add("{\"ev\":\"inputFrame\",\"req\":" + w.Req + ",\"frame\":" + json + "}");
                inputWaiters.RemoveAt(i);
                i--;
            }
            return lines;
        }

        // The first ring picture started at or after "at" on the monitor that holds (x, y). Under ringGate.
        static RingShot ShotFrom(int at, int x, int y)
        {
            RingShot best = null;
            foreach (RingShot r in ring)
            {
                if (unchecked(r.Tick - at) < 0 || !OnShot(r, x, y)) continue;
                if (best == null || unchecked(r.Tick - best.Tick) < 0) best = r;
            }
            return best;
        }

        static bool InputDense()
        {
            lock (ringGate)
            {
                if (inputWaiters.Count > 0) return true;
                return typedEver && unchecked(Environment.TickCount - lastTyped) < InputTiming.DenseHoldMs;
            }
        }

        // ---- the ring: the screen under the cursor, every 0.1 s while recording
        static void RingLoop()
        {
            bool logged = false;
            int lastWatch = Environment.TickCount, lastRehook = 0;
            while (!exiting)
            {
                int start = Environment.TickCount;
                CheckSilence(start);
                if (recording && !resting && unchecked(start - lastWatch) >= 500)
                {
                    lastWatch = start;
                    lastRehook = WatchHooks(lastRehook);
                }
                if (!recording)
                {
                    ClearRing();
                    ringWake.WaitOne(500);
                    continue;
                }
                try
                {
                    Native.POINT p;
                    Native.GetCursorPos(out p);
                    RingShot s = new RingShot();
                    s.Tick = start;
                    s.F = Imaging.Capture(p.x, p.y, 0);
                    s.End = Environment.TickCount;
                    lock (ringGate)
                    {
                        ring.Add(s);
                        while (ring.Count > RingMax) { ring[0].F.Image.Dispose(); ring.RemoveAt(0); }
                        Observe(burst, s);
                        foreach (InputWaiter w in inputWaiters) if (w.B != burst) Observe(w.B, s);
                    }
                }
                catch (Exception ex)
                {
                    if (!logged) { logged = true; Out.Line("{\"ev\":\"log\",\"msg\":" + Json.Str("ring: " + ex.Message) + "}"); }
                }
                List<string> lines;
                lock (ringGate) lines = SettleInputs(false);
                foreach (string l in lines) Out.Line(l);
                int spent = unchecked(Environment.TickCount - start);
                // a slow screen still leaves the processor some rest; while typing, every 0.03 s
                if (InputDense()) ringWake.WaitOne(Math.Max(InputTiming.DenseMinRestMs, InputTiming.DenseIntervalMs - spent));
                else ringWake.WaitOne(Math.Max(30, RingIntervalMs - spent));
            }
            ClearRing();
        }

        static void ClearRing()
        {
            lock (ringGate)
            {
                foreach (RingShot s in ring) s.F.Image.Dispose();
                ring.Clear();
            }
        }

        // The newest ring picture taken before tick on the monitor that holds (x, y): a copy of it
        // becomes a frame of its own. Without one (just started, another monitor, the ring stalled),
        // the screen as it is now.
        static string FrameBefore(int x, int y, int tick)
        {
            Frame copy = null;
            int age = 0;
            lock (ringGate)
            {
                RingShot s = ShotBefore(x, y, tick);
                if (s != null)
                {
                    copy = CloneShot(s);
                    age = unchecked(tick - s.Tick);
                }
            }
            if (copy == null) return CaptureJson(x, y);
            copy.Id = Interlocked.Increment(ref frameSeq);
            copy.AgeMs = age;
            worker.Add(copy);
            return copy.ToJson();
        }

        // The newest ring picture started before tick (not older than 1.5 s) on the monitor that holds
        // (x, y). Under ringGate.
        static RingShot ShotBefore(int x, int y, int tick)
        {
            for (int i = ring.Count - 1; i >= 0; i--)
            {
                RingShot s = ring[i];
                int a = unchecked(tick - s.Tick);
                if (a < 0 || a > RingMaxAgeMs) continue;
                if (!OnShot(s, x, y)) continue;
                return s;
            }
            return null;
        }

        static bool OnShot(RingShot s, int x, int y)
        {
            Frame f = s.F;
            return x >= f.OriginX && y >= f.OriginY && x < f.OriginX + f.Image.Width && y < f.OriginY + f.Image.Height;
        }

        static Frame CloneShot(RingShot s)
        {
            Frame f = s.F;
            Frame copy = new Frame();
            copy.Image = f.Image.Clone(new Rectangle(0, 0, f.Image.Width, f.Image.Height), PixelFormat.Format32bppRgb);
            copy.OriginX = f.OriginX;
            copy.OriginY = f.OriginY;
            copy.Scale = f.Scale;
            return copy;
        }

        // Windows may have removed a hook (see above). Input that the hooks did not see means that:
        // put them back.
        static int WatchHooks(int lastRehook)
        {
            try
            {
                Native.LASTINPUTINFO li = new Native.LASTINPUTINFO();
                li.cbSize = (uint)Marshal.SizeOf(typeof(Native.LASTINPUTINFO));
                if (!Native.GetLastInputInfo(ref li)) return lastRehook;
                int lastInput = unchecked((int)li.dwTime);
                int m = lastMouseHookTick, k = lastKeyHookTick;
                int seen = unchecked(m - k) > 0 ? m : k;
                int now = Environment.TickCount;
                if (unchecked(lastInput - seen) > 1000 && unchecked(now - lastRehook) > 3000 && hookThreadId != 0)
                {
                    Native.PostThreadMessage(hookThreadId, WM_APP_REHOOK, IntPtr.Zero, IntPtr.Zero);
                    Out.Line("{\"ev\":\"log\",\"msg\":\"hooks reinstalled\"}");
                    return now;
                }
            }
            catch (Exception) { }
            return lastRehook;
        }

        // ---- self test of the picture of an input (InputTiming)
        static Bitmap TestScreen(int chars, bool caretOn, int caretX)
        {
            Bitmap b = new Bitmap(200, 100, PixelFormat.Format32bppRgb);
            using (Graphics g = Graphics.FromImage(b))
            {
                g.Clear(Color.White);
                for (int i = 0; i < chars; i++) g.FillRectangle(Brushes.Black, 10 + 8 * i, 20, 6, 12);
                if (caretOn) g.FillRectangle(Brushes.Black, caretX, 18, 1, 16);
            }
            return b;
        }

        static void TestShot(int start, Bitmap img)
        {
            RingShot rs = new RingShot();
            rs.Tick = start;
            rs.End = unchecked(start + 5);
            rs.F = new Frame();
            rs.F.Image = img;
            rs.F.Scale = 1;
            lock (ringGate)
            {
                ring.Add(rs);
                while (ring.Count > RingMax) { ring[0].F.Image.Dispose(); ring.RemoveAt(0); }
                Observe(burst, rs);
                foreach (InputWaiter w in inputWaiters) if (w.B != burst) Observe(w.B, rs);
            }
        }

        static List<string> TestSettle(InputWaiter add, bool all)
        {
            lock (ringGate)
            {
                if (add != null) inputWaiters.Add(add);
                return SettleInputs(all);
            }
        }

        static int SelfTestInput()
        {
            int failures = 0;
            // keys (the whole table is compared with keys.js by test/recorder-claude.test.js)
            if (Keys.Classify(Keys.FromScan(0x1e, false, 0x41), false, false, false) != "typing") failures++;
            if (Keys.Classify(Keys.FromScan(0x1c, true, 0x0d), false, false, false) != "enter") failures++;
            if (Keys.Classify(Keys.FromScan(0x4b, true, 0x25), false, false, false) != "edit") failures++;
            if (Keys.Classify(Keys.FromScan(0, false, 0x41), true, false, false) != "shortcut") failures++;
            if (Keys.Classify(Keys.FromScan(0x0f, false, 0x09), false, false, false) != "tab") failures++;
            // the change of the screen
            int[] p0 = InputTiming.Pixels(TestScreen(0, false, 10));
            if (InputTiming.FrameChange(p0, InputTiming.Pixels(TestScreen(0, false, 10)), 200, 100) != InputTiming.Same) failures++;
            if (InputTiming.FrameChange(p0, InputTiming.Pixels(TestScreen(0, true, 10)), 200, 100) != InputTiming.Caret) failures++;
            if (InputTiming.FrameChange(p0, InputTiming.Pixels(TestScreen(1, true, 18)), 200, 100) != InputTiming.Change) failures++;
            // the flow: base, a caret blink, the first character on the screen 60 ms after the key
            int now = Environment.TickCount;
            lock (ringGate) { burst = null; inputWaiters.Clear(); }
            TestShot(unchecked(now - 200), TestScreen(0, false, 10));
            NoteTyped(unchecked(now - 100), true);
            Burst b1;
            lock (ringGate) b1 = burst;
            if (b1 == null || !b1.HasBase) failures++;
            TestShot(unchecked(now - 80), TestScreen(0, true, 10));
            if (b1 != null && b1.Lag >= 0) failures++; // the caret does not count
            TestShot(unchecked(now - 40), TestScreen(1, true, 18));
            if (b1 == null || b1.Lag != 60) failures++;
            NoteTyped(unchecked(now - 20), true);
            NoteTyped(unchecked(now - 15), false);
            if (b1 == null || b1.Tk != unchecked(now - 15)) failures++;
            // Enter 5 ms after the last key: the first picture started at the last key + 60 ms or later
            InputWaiter w1 = CloseBurst(unchecked(now - 10), 10, 10);
            if (w1 == null || w1.Fallback == null) { failures++; return failures; }
            List<string> l1 = TestSettle(w1, false);
            if (l1.Count != 0) failures++; // nothing started that late yet
            TestShot(unchecked(now + 30), TestScreen(2, true, 26));
            if (TestSettle(null, false).Count != 0) failures++; // started 15 ms too early
            TestShot(unchecked(now + 50), TestScreen(3, true, 34));
            List<string> l2 = TestSettle(null, false);
            if (l2.Count != 1 || l2[0].IndexOf("\"req\":" + w1.Req) < 0 || l2[0].IndexOf("\"age\":-60") < 0 ||
                l2[0].IndexOf("\"src\":\"input\"") < 0) failures++;
            // Enter long after the last key: the picture before Enter, at once
            NoteTyped(unchecked(now + 40), true);
            lock (ringGate) { if (burst != null) burst.Lag = 30; }
            if (CloseBurst(unchecked(now + 200), 10, 10) != null) failures++;
            // the screen never changed: waits, then the picture before the confirmation
            lock (ringGate) { burst = InputTiming.NewBurst(unchecked(now + 40)); burst.HasBase = true; burst.BaseW = 200; burst.BaseH = 100; }
            InputWaiter w2 = CloseBurst(unchecked(now + 60), 10, 10);
            if (w2 == null) { failures++; return failures; }
            if (TestSettle(w2, false).Count != 0) failures++;
            List<string> l3 = TestSettle(null, true); // recording paused
            if (l3.Count != 1 || l3[0].IndexOf("\"req\":" + w2.Req) < 0 || l3[0].IndexOf("\"src\"") >= 0) failures++;
            lock (ringGate) { burst = null; inputWaiters.Clear(); }
            ClearRing();
            return failures;
        }

        // ---- self test (development machine, Mono): drawing, cutting and saving without Win32.
        public static int SelfTest(string dir)
        {
            Out.Silent = true;
            Directory.CreateDirectory(dir);
            Bitmap src = new Bitmap(800, 500, PixelFormat.Format32bppRgb);
            using (Graphics g = Graphics.FromImage(src))
            {
                g.Clear(Color.White);
                g.FillRectangle(Brushes.LightGray, 100, 100, 200, 60);
            }
            Worker w = new Worker();
            int previews = 0;
            w.OnPreview = delegate (Bitmap b) { if (b.Width == 188 && b.Height == 118) previews++; b.Dispose(); };
            Frame f = new Frame(); f.Id = 1; f.Image = src; f.OriginX = 0; f.OriginY = 0; f.Scale = 1;
            w.Add(f);
            w.PreviewSize = new Size(188, 118);
            string line = "{\"cmd\":\"save\",\"req\":1,\"frame\":1,\"path\":" + Json.Str(Path.Combine(dir, "001.png")) +
                ",\"marker\":{\"shape\":\"rect\",\"rect\":[94,94,212,72],\"lineWidth\":4,\"color\":\"#ef4444\",\"corner\":6}," +
                "\"zoom\":{\"rect\":[0,0,600,400],\"path\":" + Json.Str(Path.Combine(dir, "001z.png")) + "},\"preview\":true}";
            w.Save(Json.Parse(line));
            string line2 = "{\"cmd\":\"save\",\"req\":2,\"frame\":1,\"path\":" + Json.Str(Path.Combine(dir, "002.png")) +
                ",\"marker\":{\"shape\":\"circle\",\"x\":400,\"y\":250,\"radius\":20,\"lineWidth\":4,\"color\":\"#ef4444\"},\"zoom\":null,\"preview\":false}";
            w.Save(Json.Parse(line2));
            w.Drop(1);
            ManualResetEvent done = new ManualResetEvent(false);
            w.Save(Json.Parse("{\"cmd\":\"save\",\"req\":3,\"frame\":1,\"path\":" + Json.Str(Path.Combine(dir, "003.png")) + "}"));
            ThreadPool.QueueUserWorkItem(delegate { Thread.Sleep(3000); done.Set(); });
            done.WaitOne();
            int failures = 0;
            foreach (string n in new string[] { "001.png", "001z.png", "002.png" })
                if (!File.Exists(Path.Combine(dir, n))) failures++;
            if (File.Exists(Path.Combine(dir, "003.png"))) failures++; // dropped frame must not be saved
            using (Bitmap a = new Bitmap(Path.Combine(dir, "001.png")))
            {
                Color c = a.GetPixel(94, 130); // on the left side of the red frame
                if (!(c.R > 200 && c.G < 120 && c.B < 120)) failures++;
                Color inside = a.GetPixel(150, 130);
                if (inside.R != inside.G) failures++; // the gray inside is untouched
            }
            using (Bitmap z = new Bitmap(Path.Combine(dir, "001z.png")))
                if (z.Width != 600 || z.Height != 400) failures++;
            if (previews != 1) failures++;
            if (Json.Str("a\u3042\"") != "\"a\\u3042\\\"\"") failures++;
            // the ring: the newest picture before the input, on the monitor that holds the point
            worker = w;
            lock (ringGate)
            {
                int[] ticks = { 1000, 1100, 1200 };
                int[] origins = { 0, 0, 800 };
                for (int i = 0; i < 3; i++)
                {
                    RingShot rs = new RingShot();
                    rs.Tick = ticks[i];
                    rs.F = new Frame();
                    rs.F.Image = new Bitmap(800, 500, PixelFormat.Format32bppRgb);
                    rs.F.OriginX = origins[i];
                    rs.F.Scale = 1;
                    ring.Add(rs);
                }
            }
            string j1 = FrameBefore(100, 100, 1150); // the 1100 one (1200 is after; another monitor anyway)
            string j2 = FrameBefore(900, 100, 1250); // the 1200 one, on the second monitor
            if (j1.IndexOf("\"age\":50") < 0 || j1.IndexOf("\"ox\":0") < 0) failures++;
            if (j2.IndexOf("\"age\":50") < 0 || j2.IndexOf("\"ox\":800") < 0) failures++;
            if (j1 == j2 || j1.Substring(0, 10) == j2.Substring(0, 10)) failures++; // each input gets a frame of its own
            ClearRing();
            failures += SelfTestInput();
            Console.WriteLine(failures == 0 ? "SELFTEST OK" : "SELFTEST FAILED " + failures);
            return failures;
        }
    }
}
