// Recorder.cs - Claude edition capture helper (docs/spec-claude-edition-mcp.md chapter 11).
//
// The installed Claude edition page starts Windows PowerShell, which compiles this file with
// Add-Type and calls ClmRecorder.Program.Run(). This program:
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

        // This process and its ancestors (the Claude app that started PowerShell).
        public static HashSet<uint> OwnPids()
        {
            HashSet<uint> set = new HashSet<uint>();
            uint self = (uint)Process.GetCurrentProcess().Id;
            set.Add(self);
            try
            {
                Dictionary<uint, uint> parent = new Dictionary<uint, uint>();
                IntPtr snap = CreateToolhelp32Snapshot(2 /* PROCESS */, 0);
                if (snap == IntPtr.Zero || snap == new IntPtr(-1)) return set;
                try
                {
                    PROCESSENTRY32 pe = new PROCESSENTRY32();
                    pe.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32));
                    if (Process32FirstW(snap, ref pe))
                    {
                        do { parent[pe.th32ProcessID] = pe.th32ParentProcessID; } while (Process32NextW(snap, ref pe));
                    }
                }
                finally { CloseHandle(snap); }
                uint cur = self;
                for (int i = 0; i < 8; i++)
                {
                    uint p;
                    if (!parent.TryGetValue(cur, out p) || p == 0 || set.Contains(p)) break;
                    set.Add(p);
                    cur = p;
                }
            }
            catch (Exception) { }
            return set;
        }
    }

    // ---------------------------------------------------------------- frames and images
    public class Frame
    {
        public int Id;
        public Bitmap Image;
        public int OriginX, OriginY;
        public double Scale;

        public string ToJson()
        {
            return "{\"id\":" + Id + ",\"w\":" + Image.Width + ",\"h\":" + Image.Height +
                ",\"ox\":" + OriginX + ",\"oy\":" + OriginY + ",\"scale\":" + Json.Num(Scale) + "}";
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

        const int W = 320, H = 340, WarnH = 52;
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
            TopMost = true;
            StartPosition = FormStartPosition.Manual;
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
                cp.ExStyle |= 0x80; // WS_EX_TOOLWINDOW: no taskbar button, no Alt+Tab
                return cp;
            }
        }

        protected override bool ShowWithoutActivation { get { return false; } }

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
        Rectangle ToggleR { get { return R(14, 252, W - 28, 36); } }
        Rectangle SnapR { get { return R(14, 294, (W - 28 - 6) / 2, 32); } }
        Rectangle FinishR { get { return R(14 + (W - 28 - 6) / 2 + 6, 294, (W - 28 - 6) / 2, 32); } }
        Rectangle WarnR { get { return R(14, 334, W - 28, WarnH - 8); } }

        string HitTest(Point p)
        {
            if (CloseR.Contains(p)) return "close";
            if (GridR.Contains(p)) return "openDir";
            if (MarkerR.Contains(p)) return "marker";
            if (DragR.Contains(p)) return "drag";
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
                hover == (r == MarkerR ? "marker" : "drag") ? Fg : Sub, TextFormatFlags.NoPadding | TextFormatFlags.VerticalCenter);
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
    public static class Program
    {
        static Gadget gadget;
        static Confirm confirm;
        static Worker worker;
        static IntPtr mouseHook = IntPtr.Zero, keyHook = IntPtr.Zero;
        static Native.HookProc mouseProc, keyProc; // keep the delegates alive
        static bool recording;
        static int frameSeq, reqSeq = 1000000; // page requests use small numbers; ours start high
        static HashSet<uint> ownPids;
        static readonly HashSet<uint> pressedKeys = new HashSet<uint>();
        static int lastDownButton, lastDownTime, lastDownX, lastDownY, clickCount;
        static bool dpiAware;
        static bool exiting;

        public static void Run()
        {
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
                InstallKeyHook();
                Thread reader = new Thread(ReadLoop);
                reader.IsBackground = true;
                reader.Start();
                Out.Line("{\"ev\":\"ready\",\"pictures\":" + Json.Str(Environment.GetFolderPath(Environment.SpecialFolder.MyPictures)) +
                    ",\"dpiAware\":" + Json.Bool(dpiAware) + ",\"pid\":" + Process.GetCurrentProcess().Id + "}");
            };
            gadget.FormClosed += delegate { Unhook(); };
            Application.Run(gadget);
            Unhook();
            Out.Line("{\"ev\":\"exit\"}");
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
                    // the page is gone: close
                    Post(delegate { Exit(); });
                    return;
                }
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
                        gadget.Count = (int)Json.GetNum(cmd, "count", 0);
                        gadget.Invalidate();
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
            Unhook();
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
            confirm.ShowDialog(gadget);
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
                Frame f = Imaging.Capture(x, y, ++frameSeq);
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
                Frame f = Imaging.Capture(x, y, ++frameSeq);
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
            if (gadget != null && root == gadget.Handle) return true;
            if (confirm != null && root == confirm.Handle) return true;
            return false;
        }

        static bool IsOwnAt(int x, int y, out IntPtr root)
        {
            Native.POINT p; p.x = x; p.y = y;
            root = Native.RootOf(Native.WindowFromPoint(p));
            if (IsOwnRoot(root)) return true;
            IntPtr fg = Native.RootOf(Native.GetForegroundWindow());
            return root == fg && ownPids.Contains(Native.PidOf(root));
        }

        static bool IsOwnFocus()
        {
            IntPtr fg = Native.RootOf(Native.GetForegroundWindow());
            return IsOwnRoot(fg) || ownPids.Contains(Native.PidOf(fg));
        }

        // ---- hooks
        static void SetRecording(bool on)
        {
            recording = on;
            pressedKeys.Clear();
            if (on && mouseHook == IntPtr.Zero)
            {
                mouseProc = MouseProc;
                mouseHook = Native.SetWindowsHookEx(Native.WH_MOUSE_LL, mouseProc, Native.GetModuleHandle(null), 0);
                if (mouseHook == IntPtr.Zero)
                    Out.Line("{\"ev\":\"hookError\",\"kind\":\"mouse\",\"code\":" + Marshal.GetLastWin32Error() + "}");
            }
            else if (!on && mouseHook != IntPtr.Zero)
            {
                Native.UnhookWindowsHookEx(mouseHook);
                mouseHook = IntPtr.Zero;
            }
        }

        static void InstallKeyHook()
        {
            keyProc = KeyProc;
            keyHook = Native.SetWindowsHookEx(Native.WH_KEYBOARD_LL, keyProc, Native.GetModuleHandle(null), 0);
            if (keyHook == IntPtr.Zero)
                Out.Line("{\"ev\":\"hookError\",\"kind\":\"keyboard\",\"code\":" + Marshal.GetLastWin32Error() + "}");
        }

        static void Unhook()
        {
            if (mouseHook != IntPtr.Zero) { Native.UnhookWindowsHookEx(mouseHook); mouseHook = IntPtr.Zero; }
            if (keyHook != IntPtr.Zero) { Native.UnhookWindowsHookEx(keyHook); keyHook = IntPtr.Zero; }
        }

        static IntPtr MouseProc(int nCode, IntPtr wParam, IntPtr lParam)
        {
            if (nCode >= 0 && recording)
            {
                try
                {
                    int msg = wParam.ToInt32();
                    Native.MSLLHOOKSTRUCT m = (Native.MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(Native.MSLLHOOKSTRUCT));
                    int button = 0;
                    bool down = false;
                    if (msg == Native.WM_LBUTTONDOWN) { button = 1; down = true; }
                    else if (msg == Native.WM_RBUTTONDOWN) { button = 2; down = true; }
                    else if (msg == Native.WM_MBUTTONDOWN) { button = 3; down = true; }
                    else if (msg == Native.WM_LBUTTONUP) button = 1;
                    else if (msg == Native.WM_RBUTTONUP) button = 2;
                    else if (msg == Native.WM_MBUTTONUP) button = 3;
                    if (button != 0)
                    {
                        int x = m.pt.x, y = m.pt.y;
                        IntPtr root;
                        bool own = IsOwnAt(x, y, out root);
                        if (down)
                        {
                            // click count (uiohook "clicks"): same button, within the double-click time and box
                            int dt = unchecked((int)m.time - lastDownTime);
                            int bx = Math.Max(1, Native.GetSystemMetrics(36 /* SM_CXDOUBLECLK */) / 2);
                            int by = Math.Max(1, Native.GetSystemMetrics(37 /* SM_CYDOUBLECLK */) / 2);
                            if (button == lastDownButton && dt >= 0 && dt <= Native.GetDoubleClickTime() &&
                                Math.Abs(x - lastDownX) <= bx && Math.Abs(y - lastDownY) <= by) clickCount++;
                            else clickCount = 1;
                            lastDownButton = button; lastDownTime = (int)m.time; lastDownX = x; lastDownY = y;
                            string frame = "null", uia = "null";
                            if ((button == 1 || button == 2) && !own)
                            {
                                // before the click reaches the app: the screen as it is now
                                frame = CaptureJson(x, y);
                                int req = ++reqSeq;
                                Uia.ResolveAt(req, x, y, root);
                                uia = req.ToString();
                            }
                            Out.Line("{\"ev\":\"down\",\"button\":" + button + ",\"x\":" + x + ",\"y\":" + y + ",\"clicks\":" + clickCount +
                                ",\"own\":" + Json.Bool(own) + ",\"frame\":" + frame + ",\"uiaReq\":" + uia + "}");
                        }
                        else
                        {
                            string frame = "null", uia = "null";
                            // the end of a drag: the page uses it only when "record drags" is on
                            if (button == 1 && !own && gadget.DragOn)
                            {
                                double dist = Math.Sqrt((double)(x - lastDownX) * (x - lastDownX) + (double)(y - lastDownY) * (y - lastDownY));
                                if (dist > 5)
                                {
                                    frame = CaptureJson(x, y);
                                    int req = ++reqSeq;
                                    Uia.ResolveAt(req, x, y, root);
                                    uia = req.ToString();
                                }
                            }
                            Out.Line("{\"ev\":\"up\",\"button\":" + button + ",\"x\":" + x + ",\"y\":" + y + ",\"clicks\":" + clickCount +
                                ",\"own\":" + Json.Bool(own) + ",\"frame\":" + frame + ",\"uiaReq\":" + uia + "}");
                        }
                    }
                }
                catch (Exception) { }
            }
            return Native.CallNextHookEx(mouseHook, nCode, wParam, lParam);
        }

        static bool IsModifierVk(uint vk)
        {
            return vk == 0x10 || vk == 0x11 || vk == 0x12 || vk == 0xA0 || vk == 0xA1 || vk == 0xA2 || vk == 0xA3 ||
                vk == 0xA4 || vk == 0xA5 || vk == 0x5B || vk == 0x5C;
        }

        static IntPtr KeyProc(int nCode, IntPtr wParam, IntPtr lParam)
        {
            if (nCode >= 0)
            {
                try
                {
                    int msg = wParam.ToInt32();
                    Native.KBDLLHOOKSTRUCT k = (Native.KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(Native.KBDLLHOOKSTRUCT));
                    bool down = msg == Native.WM_KEYDOWN || msg == Native.WM_SYSKEYDOWN;
                    bool up = msg == Native.WM_KEYUP || msg == Native.WM_SYSKEYUP;
                    bool ctrl = Native.Down(0x11), alt = Native.Down(0x12) || (k.flags & 0x20) != 0, shift = Native.Down(0x10);
                    bool win = Native.Down(0x5B) || Native.Down(0x5C);
                    // F9 alone takes one picture while the gadget is open; other apps do not get it
                    // (the desktop edition registers F9 as a global shortcut).
                    if (k.vkCode == 0x78 && !ctrl && !alt && !shift && !win)
                    {
                        if (down && !pressedKeys.Contains(k.vkCode))
                        {
                            pressedKeys.Add(k.vkCode);
                            Out.Line("{\"ev\":\"button\",\"id\":\"snap\",\"on\":false,\"key\":true}");
                        }
                        if (up) pressedKeys.Remove(k.vkCode);
                        return new IntPtr(1);
                    }
                    if (up) pressedKeys.Remove(k.vkCode);
                    else if (down && recording && !pressedKeys.Contains(k.vkCode))
                    {
                        pressedKeys.Add(k.vkCode); // key repeat is ignored
                        bool ext = (k.flags & 0x01) != 0;
                        bool own = IsOwnFocus();
                        Native.POINT p; Native.GetCursorPos(out p);
                        string frame = "null";
                        uint vk = k.vkCode;
                        bool important = ctrl || alt || win || vk == 0x0D || vk == 0x09 || (vk >= 0x70 && vk <= 0x7B);
                        if (!own && important && !IsModifierVk(vk)) frame = CaptureJson(p.x, p.y);
                        Out.Line("{\"ev\":\"key\",\"vk\":" + vk + ",\"scan\":" + k.scanCode + ",\"ext\":" + Json.Bool(ext) +
                            ",\"ctrl\":" + Json.Bool(ctrl) + ",\"alt\":" + Json.Bool(alt) + ",\"shift\":" + Json.Bool(shift) +
                            ",\"win\":" + Json.Bool(win) + ",\"own\":" + Json.Bool(own) + ",\"x\":" + p.x + ",\"y\":" + p.y +
                            ",\"frame\":" + frame + "}");
                    }
                }
                catch (Exception) { }
            }
            return Native.CallNextHookEx(keyHook, nCode, wParam, lParam);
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
            Console.WriteLine(failures == 0 ? "SELFTEST OK" : "SELFTEST FAILED " + failures);
            return failures;
        }
    }
}
