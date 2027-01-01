using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Speech.Recognition;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;
using System.Windows.Forms;

// Windows desktop adapter for the island. Commands and replies use one JSON line each.
class ArisHands {
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    static readonly object OutputLock = new object();
    static readonly List<AutomationElement> Elements = new List<AutomationElement>();
    static Overlay overlay;
    static IntPtr lastWindow;
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll", SetLastError = true)] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    static void MakeDpiAware() {
        // Per-monitor v2 keeps UIA, screenshots and SendInput on the same
        // physical-pixel coordinate space when displays use different scales.
        try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; }
        catch (EntryPointNotFoundException) {} catch (DllNotFoundException) {}
        SetProcessDPIAware();
    }
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
    [StructLayout(LayoutKind.Sequential)] struct MONITORINFO { public uint Size; public RECT Monitor; public RECT Work; public uint Flags; }
    [DllImport("user32.dll", SetLastError = true)] static extern bool GetWindowRect(IntPtr h, out RECT rect);
    [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr h);
    [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr h, uint flags);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool GetMonitorInfo(IntPtr h, ref MONITORINFO info);
    [DllImport("user32.dll", SetLastError = true)] static extern bool SetCursorPos(int x, int y);
    [StructLayout(LayoutKind.Sequential)] struct MouseInput { public int dx; public int dy; public uint data; public uint flags; public uint time; public UIntPtr extra; }
    [StructLayout(LayoutKind.Sequential)] struct Input { public uint type; public MouseInput mouse; }
    [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint count, Input[] inputs, int size);
    static Point MoveCursor(Point requested) {
        // Inject on the current input desktop. Opening a separate desktop first
        // can fail with ERROR_ACCESS_DENIED and prevents otherwise valid input.
        // Use the complete virtual desktop, not only the laptop's primary
        // panel. UI Automation and screenshot coordinates are virtual-screen
        // coordinates and can be negative when a display sits left/above it.
        var bounds = SystemInformation.VirtualScreen;
        int x = Math.Max(bounds.Left, Math.Min(bounds.Right - 1, requested.X));
        int y = Math.Max(bounds.Top, Math.Min(bounds.Bottom - 1, requested.Y));
        var input = new Input { type = 0, mouse = new MouseInput {
            dx = (int)Math.Round((x - bounds.Left) * 65535.0 / Math.Max(1, bounds.Width - 1)),
            dy = (int)Math.Round((y - bounds.Top) * 65535.0 / Math.Max(1, bounds.Height - 1)),
            flags = 0x0001u | 0x8000u | 0x4000u // MOVE | ABSOLUTE | VIRTUALDESK
        }};
        uint sent = SendInput(1, new[] { input }, Marshal.SizeOf(typeof(Input)));
        int sendError = sent == 1 ? 0 : Marshal.GetLastWin32Error();
        if (sent != 1 && !SetCursorPos(x, y)) {
            int setError = Marshal.GetLastWin32Error();
            throw new Exception("Windows rejected cursor movement (SendInput " + sendError + ", SetCursorPos " + setError + ").");
        }
        Point actual = Cursor.Position;
        if (Math.Abs(actual.X - x) > 2 || Math.Abs(actual.Y - y) > 2)
            throw new Exception("Windows did not move the cursor to " + x + "," + y + "; actual " + actual.X + "," + actual.Y + "; SendInput count " + sent + "; bounds " + bounds.Width + "x" + bounds.Height + ".");
        return actual;
    }
    static void MouseButton(uint down, uint up) {
        var inputs = new[] {
            new Input { type = 0, mouse = new MouseInput { flags = down } },
            new Input { type = 0, mouse = new MouseInput { flags = up } }
        };
        if (SendInput(2, inputs, Marshal.SizeOf(typeof(Input))) != 2)
            throw new Exception("Windows rejected mouse click (" + Marshal.GetLastWin32Error() + ").");
    }
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowProc callback, IntPtr extra);
    [DllImport("user32.dll", CharSet = CharSet.Auto)] static extern int GetWindowText(IntPtr h, StringBuilder text, int max);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr h, int command);
    [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
    delegate bool EnumWindowProc(IntPtr h, IntPtr extra);
    [DllImport("kernel32.dll")] static extern uint SetThreadExecutionState(uint flags);
    [StructLayout(LayoutKind.Sequential)] struct LastInput { public uint size; public uint tick; }
    [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LastInput info);
    [DllImport("user32.dll")] static extern void mouse_event(uint flags, uint dx, uint dy, int data, UIntPtr extra);
    [DllImport("user32.dll")] static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);
    static void Emit(object value) { lock (OutputLock) { Console.WriteLine(Json.Serialize(value)); Console.Out.Flush(); } }
    static string Str(Dictionary<string, object> d, string k, string fallback = "") { object v; return d.TryGetValue(k, out v) && v != null ? Convert.ToString(v) : fallback; }
    static double Num(object v) { return Convert.ToDouble(v); }
    static Point Pos(Dictionary<string, object> d, string key) {
        object v; if (!d.TryGetValue(key, out v)) return Cursor.Position;
        var a = v as System.Collections.IList;
        if (a == null || a.Count < 2) return Cursor.Position;
        return new Point((int)Num(a[0]), (int)Num(a[1]));
    }
    static void Key(byte k, bool down) { keybd_event(k, 0, down ? 0u : 2u, UIntPtr.Zero); }
    static byte KeyCode(string s) {
        s = s.Trim().ToLowerInvariant();
        if (s.Length == 1) {
            char c = char.ToUpperInvariant(s[0]);
            if ((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) return (byte)c;
        }
        Keys k;
        if (s == "return") return 13;
        if (s == "esc") return 27;
        if (s == "space") return 32;
        if (s == "page_down") return 34;
        if (s == "page_up") return 33;
        if (Enum.TryParse<Keys>(s, true, out k)) return (byte)k;
        throw new Exception("Unknown key: " + s);
    }
    static void KeysAction(string text, int repeats, int holdMs) {
        var mods = new List<byte>(); byte key = 0;
        foreach (string part in text.Split('+')) {
            string p = part.Trim().ToLowerInvariant();
            if (p == "cmd" || p == "command" || p == "super" || p == "ctrl" || p == "control") mods.Add(17);
            else if (p == "shift") mods.Add(16);
            else if (p == "alt" || p == "option") mods.Add(18);
            else if (p == "win" || p == "windows") mods.Add(91);
            else key = KeyCode(p);
        }
        try {
            foreach (byte m in mods) Key(m, true);
            for (int i = 0; i < Math.Max(1, Math.Min(100, repeats)); i++) {
                if (key != 0) Key(key, true);
                Thread.Sleep(Math.Max(10, holdMs));
                if (key != 0) Key(key, false);
            }
        } finally { if (key != 0) Key(key, false); for (int i = mods.Count - 1; i >= 0; i--) Key(mods[i], false); }
    }
    static string AppName(IntPtr h) {
        try { uint pid; GetWindowThreadProcessId(h, out pid); using (var process = System.Diagnostics.Process.GetProcessById((int)pid)) return process.ProcessName; }
        catch { return ""; }
    }
    static bool IsArisProcess(string name) { return name.Equals("ArisHands", StringComparison.OrdinalIgnoreCase) || name.Equals("ARIS", StringComparison.OrdinalIgnoreCase) || name.Equals("electron", StringComparison.OrdinalIgnoreCase); }
    static AutomationElement Front() {
        IntPtr h = GetForegroundWindow();
      if (h != IntPtr.Zero && !IsArisProcess(AppName(h))) lastWindow = h;
        return AutomationElement.FromHandle(lastWindow != IntPtr.Zero ? lastWindow : h);
    }
    static List<object> DesktopWindows() {
        var rows = new List<object>(); IntPtr foreground = GetForegroundWindow();
        // UI Automation's desktop children are reliable in ARIS's interactive
        // Windows session; EnumWindows was returning an empty list here even
        // while the same API could read the foreground application's controls.
        var windows = AutomationElement.RootElement.FindAll(TreeScope.Children, Condition.TrueCondition);
        foreach (AutomationElement window in windows) {
            try {
                var c = window.Current;
                IntPtr h = new IntPtr(c.NativeWindowHandle);
                string title = c.Name ?? ""; string app = AppNameForElement(window);
                // Process metadata can be access-denied for elevated windows.
                // Their UIA title remains available and is enough for app matching.
                if (string.IsNullOrEmpty(app)) app = title;
                if (h == IntPtr.Zero || string.IsNullOrWhiteSpace(title) || IsArisProcess(app)) continue;
                rows.Add(new { app = app, title = title, foreground = h == foreground });
            } catch (ElementNotAvailableException) {} catch (InvalidOperationException) {}
        }
        return rows;
    }
    static string InvokeAt(Point point) {
        var element = AutomationElement.FromPoint(new System.Windows.Point(point.X, point.Y));
        object pattern;
        if (element.TryGetCurrentPattern(InvokePattern.Pattern, out pattern)) { ((InvokePattern)pattern).Invoke(); return "invoke"; }
        if (element.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pattern)) { ((SelectionItemPattern)pattern).Select(); return "select"; }
        if (element.TryGetCurrentPattern(TogglePattern.Pattern, out pattern)) { ((TogglePattern)pattern).Toggle(); return "toggle"; }
        if (element.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out pattern)) { ((ExpandCollapsePattern)pattern).Expand(); return "expand"; }
        throw new Exception("Windows blocked pointer input and this screen item has no accessible click action.");
    }
    static object Describe(AutomationElement e) {
        var c = e.Current; var r = c.BoundingRectangle;
        return new { role = "AX" + c.ControlType.ProgrammaticName.Replace("ControlType.", ""), name = c.Name ?? "", x = r.IsEmpty ? 0 : r.X, y = r.IsEmpty ? 0 : r.Y, w = r.IsEmpty ? 0 : r.Width, h = r.IsEmpty ? 0 : r.Height };
    }
    static object ListElements(int limit) {
        Elements.Clear();
        var root = Front(); var result = new List<object>();
        var queue = new Queue<AutomationElement>(); queue.Enqueue(root);
        var walker = TreeWalker.ControlViewWalker;
        int visited = 0;
        while (queue.Count > 0 && result.Count < Math.Min(300, limit) && visited++ < 1000) {
            var e = queue.Dequeue();
            try {
                var c = e.Current; var r = c.BoundingRectangle;
                if (!c.IsPassword && !r.IsEmpty && r.Width > 0 && r.Height > 0 && !c.IsOffscreen) {
                    Elements.Add(e); int id = Elements.Count;
                    result.Add(new { id = id, win = 0, role = "AX" + c.ControlType.ProgrammaticName.Replace("ControlType.", ""), name = c.Name ?? "", x = r.X, y = r.Y, w = r.Width, h = r.Height });
                }
                var child = walker.GetFirstChild(e);
                while (child != null && queue.Count < 1000) { queue.Enqueue(child); child = walker.GetNextSibling(child); }
            } catch (ElementNotAvailableException) {} catch (InvalidOperationException) {}
        }
        return new { elements = result, windows = new[] { new { app = AppName(lastWindow), title = root.Current.Name, front = true } } };
    }
    static bool IsFullScreen(IntPtr h) {
        RECT window; if (!GetWindowRect(h, out window)) return false;
        IntPtr monitor = MonitorFromWindow(h, 2); // nearest monitor
        if (monitor == IntPtr.Zero) return false;
        var info = new MONITORINFO(); info.Size = (uint)Marshal.SizeOf(typeof(MONITORINFO));
        if (!GetMonitorInfo(monitor, ref info)) return false;
        return Math.Abs(window.Left - info.Monitor.Left) <= 2
            && Math.Abs(window.Top - info.Monitor.Top) <= 2
            && Math.Abs(window.Right - info.Monitor.Right) <= 2
            && Math.Abs(window.Bottom - info.Monitor.Bottom) <= 2;
    }
    static object Handle(Dictionary<string, object> d) {
        string op = Str(d, "op"); Point p = Pos(d, "at");
        switch (op) {
        case "info": case "permissions":
            var b = SystemInformation.VirtualScreen;
            return new { left = b.Left, top = b.Top, width = b.Width, height = b.Height };
        case "cursor": return new { x = Cursor.Position.X, y = Cursor.Position.Y };
        case "system":
            var input = new LastInput(); input.size = (uint)Marshal.SizeOf(input);
            GetLastInputInfo(ref input);
            var power = SystemInformation.PowerStatus;
            bool battery = power.PowerLineStatus == PowerLineStatus.Offline && power.BatteryChargeStatus != BatteryChargeStatus.NoSystemBattery;
            return new { idle = unchecked((uint)Environment.TickCount - input.tick), battery = battery ? (int)(power.BatteryLifePercent * 100) : 100 };
        case "target":
            var f = Front(); return new { app = AppName(lastWindow), id = AppName(lastWindow), pid = 0, title = f.Current.Name };
        case "windows":
            return new { windows = DesktopWindows() };
        case "activate":
            string wantedApp = Str(d, "app"); string wantedTitle = Str(d, "title");
            IntPtr match = IntPtr.Zero; string matchedTitle = "";
            var topWindows = AutomationElement.RootElement.FindAll(TreeScope.Children, Condition.TrueCondition);
            foreach (AutomationElement item in topWindows) {
                try {
                    var c = item.Current; IntPtr h = new IntPtr(c.NativeWindowHandle); string title = c.Name ?? "";
                    string app = AppNameForElement(item); if (string.IsNullOrEmpty(app)) app = title;
                    bool appMatch = wantedApp.Length > 0 && app.Equals(wantedApp, StringComparison.OrdinalIgnoreCase);
                    bool titleMatch = wantedTitle.Length > 0 && title.Equals(wantedTitle, StringComparison.OrdinalIgnoreCase);
                    if (h != IntPtr.Zero && !IsArisProcess(app) && (appMatch || titleMatch)) { match = h; matchedTitle = title; break; }
                } catch (ElementNotAvailableException) {} catch (InvalidOperationException) {}
            }
            if (match == IntPtr.Zero) throw new Exception("No matching app window was found.");
            ShowWindowAsync(match, 9); BringWindowToTop(match); SetForegroundWindow(match);
            return new { app = AppName(match), title = matchedTitle, foreground = match == GetForegroundWindow() };
        case "window_mode":
            string requestedApp = Str(d, "app"); string requestedTitle = Str(d, "title"); string mode = Str(d, "mode");
            IntPtr target = IntPtr.Zero; string targetTitle = "";
            var candidates = AutomationElement.RootElement.FindAll(TreeScope.Children, Condition.TrueCondition);
            foreach (AutomationElement item in candidates) {
                try {
                    var c = item.Current; IntPtr h = new IntPtr(c.NativeWindowHandle); string title = c.Name ?? "";
                    string app = AppNameForElement(item); if (string.IsNullOrEmpty(app)) app = title;
                    bool appMatch = requestedApp.Length > 0 && app.Equals(requestedApp, StringComparison.OrdinalIgnoreCase);
                    bool titleMatch = requestedTitle.Length > 0 && title.Equals(requestedTitle, StringComparison.OrdinalIgnoreCase);
                    if (h != IntPtr.Zero && !IsArisProcess(app) && (appMatch || titleMatch)) { target = h; targetTitle = title; if (h == GetForegroundWindow()) break; }
                } catch (ElementNotAvailableException) {} catch (InvalidOperationException) {}
            }
            if (target == IntPtr.Zero) throw new Exception("No matching app window was found.");
            ShowWindowAsync(target, 9); BringWindowToTop(target); SetForegroundWindow(target); Thread.Sleep(80);
            if (target != GetForegroundWindow()) throw new Exception("Windows did not focus the requested app window.");
            if (mode == "maximize") {
                ShowWindowAsync(target, 3); Thread.Sleep(180);
                return new { app = AppName(target), title = targetTitle, mode = mode, success = IsZoomed(target), fullscreen = IsFullScreen(target) };
            }
            if (mode != "fullscreen") throw new Exception("Unknown window mode.");
            if (!IsFullScreen(target)) { KeysAction("f11", 1, 10); Thread.Sleep(350); }
            return new { app = AppName(target), title = targetTitle, mode = mode, success = IsFullScreen(target), fullscreen = IsFullScreen(target), maximized = IsZoomed(target) };
        case "awake":
            SetThreadExecutionState(d.ContainsKey("on") && Convert.ToBoolean(d["on"]) ? 0x80000001u : 0x80000000u);
            break;
        case "close_window":
            var wanted = Str(d, "app");
            var windows = AutomationElement.RootElement.FindAll(TreeScope.Children, Condition.TrueCondition);
            foreach (AutomationElement win in windows) {
                if (!string.Equals(win.Current.Name, wanted, StringComparison.OrdinalIgnoreCase) &&
                    !string.Equals(AppNameForElement(win), wanted, StringComparison.OrdinalIgnoreCase)) continue;
                object pattern;
                if (win.TryGetCurrentPattern(WindowPattern.Pattern, out pattern)) { ((WindowPattern)pattern).Close(); return new Dictionary<string, object>(); }
            }
            throw new Exception("No matching open window was found.");
        case "inspect": return Describe(d.ContainsKey("at") ? AutomationElement.FromPoint(new System.Windows.Point(p.X, p.Y)) : Front());
        case "elements": return ListElements(d.ContainsKey("limit") ? Convert.ToInt32(d["limit"]) : 150);
        case "press": case "focus":
            int n = Convert.ToInt32(d["element"]);
            if (n < 1 || n > Elements.Count) throw new Exception("Element is no longer available.");
            var el = Elements[n - 1];
            if (op == "focus") el.SetFocus();
            else {
                object pattern;
                if (el.TryGetCurrentPattern(InvokePattern.Pattern, out pattern)) ((InvokePattern)pattern).Invoke();
                else if (el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pattern)) ((SelectionItemPattern)pattern).Select();
                else if (el.TryGetCurrentPattern(TogglePattern.Pattern, out pattern)) ((TogglePattern)pattern).Toggle();
                else throw new Exception("Element cannot be pressed.");
            }
            break;
        case "show": overlay.Visible = d.ContainsKey("visible") && Convert.ToBoolean(d["visible"]); overlay.Follow = !d.ContainsKey("follow") || Convert.ToBoolean(d["follow"]); break;
        case "say": overlay.Message = Str(d, "text"); overlay.Until = DateTime.Now.AddMilliseconds(d.ContainsKey("ms") ? Convert.ToInt32(d["ms"]) : 4000); break;
        case "point": overlay.PointAt = p; break;
        case "move":
            var moved = MoveCursor(p); Thread.Sleep(40); return new { x = moved.X, y = moved.Y };
        case "click":
            string button = Str(d, "button", "left");
            try { MoveCursor(p); }
            catch {
                if (button != "left") throw;
                return new { input = "accessibility", method = InvokeAt(p) };
            }
            Thread.Sleep(80);
            uint down = button == "right" ? 8u : button == "middle" ? 32u : 2u;
            uint up = button == "right" ? 16u : button == "middle" ? 64u : 4u;
            try {
                int count = Math.Max(1, Math.Min(2, d.ContainsKey("count") ? Convert.ToInt32(d["count"]) : 1));
                for (int i = 0; i < count; i++) { MouseButton(down, up); Thread.Sleep(70); }
            } catch {
                if (button != "left") throw;
                return new { input = "accessibility", method = InvokeAt(p) };
            }
            return new { x = Cursor.Position.X, y = Cursor.Position.Y };
        case "down": case "up": Cursor.Position = p; mouse_event(op == "down" ? 2u : 4u,0,0,0,UIntPtr.Zero); break;
        case "drag":
            Cursor.Position = Pos(d, "from"); mouse_event(2,0,0,0,UIntPtr.Zero);
            try { Cursor.Position = p; Thread.Sleep(100); } finally { mouse_event(4,0,0,0,UIntPtr.Zero); } break;
        case "scroll":
            Cursor.Position = p;
            int amount = (d.ContainsKey("amount") ? Convert.ToInt32(d["amount"]) : 3) * 120;
            string dir = Str(d, "direction");
            mouse_event(dir == "left" || dir == "right" ? 0x1000u : 0x800u, 0, 0, dir == "down" || dir == "left" ? -amount : amount, UIntPtr.Zero); break;
        case "key": case "hold":
            KeysAction(Str(d, "text"), d.ContainsKey("repeat") ? Convert.ToInt32(d["repeat"]) : 1, op == "hold" ? Math.Min(300000, (int)(1000 * Num(d.ContainsKey("seconds") ? d["seconds"] : 1))) : 10); break;
        case "type": case "paste":
            string text = Str(d, "text");
            try {
                var focused = AutomationElement.FocusedElement; object valuePattern;
                if (focused != null && focused.TryGetCurrentPattern(ValuePattern.Pattern, out valuePattern)) {
                    var value = (ValuePattern)valuePattern;
                    if (!value.Current.IsReadOnly) { value.SetValue(text); break; }
                }
            } catch (ElementNotAvailableException) {} catch (InvalidOperationException) {}
            IDataObject saved = null;
            try {
                saved = Clipboard.GetDataObject();
                Clipboard.SetText(text.Length > 0 ? text : " ");
                KeysAction("ctrl+v", 1, 10); Thread.Sleep(500);
            } finally { if (saved != null) { try { Clipboard.SetDataObject(saved, true); } catch {} } else { try { Clipboard.Clear(); } catch {} } }
            break;
        case "capture":
            var bounds = SystemInformation.VirtualScreen;
            object region;
            if (d.TryGetValue("region", out region)) {
                var a = region as System.Collections.IList;
                if (a != null && a.Count == 4) bounds = new Rectangle((int)Num(a[0]), (int)Num(a[1]), (int)Num(a[2]), (int)Num(a[3]));
            }
            if (bounds.Width < 1 || bounds.Height < 1) throw new Exception("Invalid capture region.");
            using (var bmp = new Bitmap(bounds.Width, bounds.Height)) {
                using (var g = Graphics.FromImage(bmp)) g.CopyFromScreen(bounds.Location, Point.Empty, bounds.Size);
                double scale = Math.Min(1, 1024.0 / Math.Max(bounds.Width, bounds.Height));
                using (var small = new Bitmap(bmp, new Size(Math.Max(1, (int)(bounds.Width * scale)), Math.Max(1, (int)(bounds.Height * scale)))))
                    small.Save(Str(d, "file"), System.Drawing.Imaging.ImageFormat.Jpeg);
            } break;
        case "transcribe":
            using (var speech = new SpeechRecognitionEngine()) {
                speech.LoadGrammar(new DictationGrammar()); speech.SetInputToWaveFile(Str(d, "file"));
                var rec = speech.Recognize(); return new { text = rec == null ? "" : rec.Text };
            }
        case "read": throw new Exception("Screen OCR is unavailable on this Windows adapter.");
        default: throw new Exception("Unknown operation: " + op);
        }
        return new Dictionary<string, object>();
    }
    static string AppNameForElement(AutomationElement e) {
        try { return System.Diagnostics.Process.GetProcessById(e.Current.ProcessId).ProcessName; } catch { return ""; }
    }
    class Overlay : Form {
        public bool Follow = true;
        public Point PointAt;
        public string Message = "";
        public DateTime Until;
        protected override bool ShowWithoutActivation { get { return true; } }
        protected override CreateParams CreateParams { get { var cp = base.CreateParams; cp.ExStyle |= 0x20 | 0x80 | 0x08000000; return cp; } }
        public Overlay() {
            FormBorderStyle = FormBorderStyle.None; TopMost = true; ShowInTaskbar = false;
            BackColor = Color.Magenta; TransparencyKey = Color.Magenta; Size = new Size(340, 110);
            var timer = new System.Windows.Forms.Timer(); timer.Interval = 30;
            timer.Tick += delegate { if (!base.Visible) return; var p = Follow ? Cursor.Position : PointAt; Location = new Point(p.X + 12, p.Y + 12); Invalidate(); }; timer.Start();
        }
        protected override void OnPaint(PaintEventArgs e) {
            var g = e.Graphics; g.SmoothingMode = SmoothingMode.AntiAlias;
            if (DateTime.Now < Until && Message.Length > 0) {
                using (var brush = new SolidBrush(Color.FromArgb(30,30,34))) g.FillRectangle(brush, 0, 2, 340, 100);
                TextRenderer.DrawText(g, Message, new Font("Segoe UI", 10), new Rectangle(8,8,324,90), Color.White, TextFormatFlags.WordBreak | TextFormatFlags.EndEllipsis);
            }
        }
    }
    [STAThread] static void Main() {
        MakeDpiAware(); Application.EnableVisualStyles();
        overlay = new Overlay();
        var reader = new System.Windows.Forms.Timer(); reader.Interval = 10;
        // The UI thread owns clipboard and window operations.
        var lines = new System.Collections.Concurrent.ConcurrentQueue<string>();
        var input = new Thread(delegate() { string line; while ((line = Console.ReadLine()) != null) lines.Enqueue(line); lines.Enqueue(null); });
        input.IsBackground = true; input.Start();
        reader.Tick += delegate {
            string line;
            while (lines.TryDequeue(out line)) {
                if (line == null) { Application.Exit(); return; }
                object id = null;
                try {
                    var d = Json.Deserialize<Dictionary<string, object>>(line); d.TryGetValue("id", out id);
                    var result = Handle(d);
                    var map = Json.Deserialize<Dictionary<string, object>>(Json.Serialize(result)); map["id"] = id; Emit(map);
                } catch (Exception ex) { Emit(new { id = id, error = ex.Message }); }
            }
        };
        reader.Start(); Application.Run();
    }
}
