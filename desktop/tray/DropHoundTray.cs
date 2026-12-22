// DropHound tray helper for Windows: the icon by the clock, its menu, "start with Windows",
// keeping the PC awake while mining, and keeping the miner's browser window out of sight.
// DropHound.exe starts it and talks to it over stdin/stdout, one line per message:
//   in:  tip <text> | paused 0|1 | awake 0|1 | browser 0|1 | balloon <title>|<text> | lang da|en | quit
//        update <version> (empty: none) | updateballoon <title>|<text> (a click on it sends update)
//   out: open | pause | resume | update | quit
// Built with the C# compiler that ships with Windows (.NET Framework 4).
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

static class Program
{
    [STAThread]
    static void Main(string[] args)
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.Run(new TrayApp(args.Length > 0 ? args[0] : null, args.Length > 1 ? args[1] : null));
    }
}

class TrayApp : ApplicationContext
{
    const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
    const string RunName = "DropHound";
    // Where the miner's browser window lives while hidden: far off every screen.
    const int OffscreenX = -30000;

    readonly NotifyIcon icon = new NotifyIcon();
    readonly Control ui = new Control();
    readonly string exePath;
    readonly ToolStripMenuItem openItem, pauseItem, autoItem, browserItem, updateItem, quitItem;
    readonly System.Windows.Forms.Timer windowTimer = new System.Windows.Forms.Timer();
    readonly HashSet<IntPtr> tucked = new HashSet<IntPtr>();
    bool paused, showBrowser, da = true, updateBalloon;
    string update = "";

    public TrayApp(string iconPath, string exe)
    {
        exePath = exe;
        ui.CreateControl();
        try { icon.Icon = iconPath != null && File.Exists(iconPath) ? new Icon(iconPath) : SystemIcons.Application; }
        catch { icon.Icon = SystemIcons.Application; }
        icon.Text = "DropHound";

        var menu = new ContextMenuStrip();
        openItem = new ToolStripMenuItem("", null, (s, e) => Send("open"));
        openItem.Font = new Font(openItem.Font, FontStyle.Bold);
        pauseItem = new ToolStripMenuItem("", null, (s, e) => Send(paused ? "resume" : "pause"));
        autoItem = new ToolStripMenuItem("", null, (s, e) => SetAutostart(!autoItem.Checked));
        browserItem = new ToolStripMenuItem("", null, (s, e) => { showBrowser = !showBrowser; TuckWindows(); Label(); });
        updateItem = new ToolStripMenuItem("", null, (s, e) => Send("update"));
        updateItem.Visible = false;
        quitItem = new ToolStripMenuItem("", null, (s, e) => Send("quit"));
        menu.Items.AddRange(new ToolStripItem[] { openItem, updateItem, pauseItem, new ToolStripSeparator(), autoItem, browserItem, new ToolStripSeparator(), quitItem });
        menu.Opening += (s, e) => { autoItem.Checked = AutostartOn(); };
        icon.ContextMenuStrip = menu;
        icon.MouseClick += (s, e) => { if (e.Button == MouseButtons.Left) Send("open"); };
        icon.BalloonTipClicked += (s, e) => { if (updateBalloon) Send("update"); };
        icon.Visible = true;
        Label();

        windowTimer.Interval = 1500;
        windowTimer.Tick += (s, e) => TuckWindows();
        windowTimer.Start();

        var reader = new Thread(ReadInput) { IsBackground = true };
        reader.Start();
    }

    void Label()
    {
        openItem.Text = da ? "Åbn DropHound" : "Open DropHound";
        pauseItem.Text = paused ? (da ? "Fortsæt mining" : "Resume mining") : (da ? "Sæt på pause" : "Pause mining");
        autoItem.Text = da ? "Start med Windows" : "Start with Windows";
        browserItem.Text = showBrowser ? (da ? "Skjul browservinduet" : "Hide the browser window") : (da ? "Vis browservinduet" : "Show the browser window");
        updateItem.Text = (da ? "Hent version " : "Get version ") + update;
        updateItem.Visible = update != "";
        quitItem.Text = da ? "Afslut" : "Quit";
    }

    static void Send(string line)
    {
        try { Console.Out.WriteLine(line); Console.Out.Flush(); } catch { }
    }

    void ReadInput()
    {
        var stdin = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8);
        string line;
        while ((line = stdin.ReadLine()) != null)
        {
            var l = line;
            ui.BeginInvoke((Action)(() => Handle(l)));
        }
        // DropHound is gone: so are we.
        ui.BeginInvoke((Action)Quit);
    }

    void Handle(string line)
    {
        int sp = line.IndexOf(' ');
        string cmd = sp < 0 ? line : line.Substring(0, sp), arg = sp < 0 ? "" : line.Substring(sp + 1);
        switch (cmd)
        {
            case "tip": icon.Text = arg.Length > 63 ? arg.Substring(0, 62) + "…" : arg; break;
            case "paused": paused = arg == "1"; Label(); break;
            case "awake": KeepAwake(arg == "1"); break;
            case "lang": da = arg != "en"; Label(); break;
            case "browser": // signing in: show the miner's browser, then hide it again
                showBrowser = arg == "1"; TuckWindows(); Label();
                break;
            case "update": update = arg.Trim(); Label(); break;
            case "balloon":
            case "updateballoon":
                updateBalloon = cmd == "updateballoon";
                var parts = arg.Split(new[] { '|' }, 2);
                icon.ShowBalloonTip(5000, parts[0], parts.Length > 1 ? parts[1] : "", ToolTipIcon.None);
                break;
            case "quit": Quit(); break;
        }
    }

    void Quit()
    {
        KeepAwake(false);
        icon.Visible = false;
        icon.Dispose();
        ExitThread();
    }

    // ---- keep the PC from sleeping while mining (the screen may still turn off) ----
    [DllImport("kernel32.dll")] static extern uint SetThreadExecutionState(uint flags);
    const uint ES_CONTINUOUS = 0x80000000, ES_SYSTEM_REQUIRED = 0x00000001;
    void KeepAwake(bool on) { SetThreadExecutionState(on ? ES_CONTINUOUS | ES_SYSTEM_REQUIRED : ES_CONTINUOUS); }

    // ---- start with Windows (current user only) ----
    bool AutostartOn()
    {
        using (var k = Registry.CurrentUser.OpenSubKey(RunKey)) return k != null && k.GetValue(RunName) != null;
    }
    void SetAutostart(bool on)
    {
        if (exePath == null) return;
        using (var k = Registry.CurrentUser.CreateSubKey(RunKey))
        {
            if (on) k.SetValue(RunName, "\"" + exePath + "\" --background");
            else k.DeleteValue(RunName, false);
        }
        autoItem.Checked = AutostartOn();
    }

    // ---- the miner's browser window: playing, but off screen and off the taskbar ----
    delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hWnd, out RECT r);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr hWnd, int index);
    [DllImport("user32.dll")] static extern int SetWindowLong(IntPtr hWnd, int index, int value);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hWnd, int cmd);
    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hWnd);
    [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left, Top, Right, Bottom; }
    const int GWL_EXSTYLE = -20, WS_EX_TOOLWINDOW = 0x80, WS_EX_APPWINDOW = 0x40000, SW_HIDE = 0, SW_SHOWNORMAL = 1, SW_SHOWNOACTIVATE = 4;
    const uint SWP_NOSIZE = 1, SWP_NOZORDER = 4, SWP_NOACTIVATE = 0x10, SWP_FRAMECHANGED = 0x20;

    // Process id -> parent id, from a snapshot of all processes.
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32FirstW(IntPtr snap, ref PROCESSENTRY32 e);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32NextW(IntPtr snap, ref PROCESSENTRY32 e);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct PROCESSENTRY32
    {
        public uint dwSize, cntUsage, th32ProcessID; public IntPtr th32DefaultHeapID; public uint th32ModuleID, cntThreads, th32ParentProcessID; public int pcPriClassBase; public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile;
    }
    static Dictionary<uint, KeyValuePair<uint, string>> Processes()
    {
        var map = new Dictionary<uint, KeyValuePair<uint, string>>();
        IntPtr snap = CreateToolhelp32Snapshot(2, 0); // TH32CS_SNAPPROCESS
        if (snap == IntPtr.Zero || snap == new IntPtr(-1)) return map;
        var e = new PROCESSENTRY32 { dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32)) };
        for (bool ok = Process32FirstW(snap, ref e); ok; ok = Process32NextW(snap, ref e))
            map[e.th32ProcessID] = new KeyValuePair<uint, string>(e.th32ParentProcessID, e.szExeFile.ToLowerInvariant());
        CloseHandle(snap);
        return map;
    }

    uint minerPid; // DropHound.exe: it started us, and it starts the browser that plays the streams

    // The miner's browser windows: Edge/Chrome started directly by DropHound.exe. (The dashboard
    // window is started through another process, so it is never touched.) While hidden they stay
    // off screen and off the taskbar; "Show the browser window" brings them in.
    void TuckWindows()
    {
        var procs = Processes();
        KeyValuePair<uint, string> me;
        if (minerPid == 0 && procs.TryGetValue((uint)Process.GetCurrentProcess().Id, out me)) minerPid = me.Key;
        if (minerPid == 0) return;
        tucked.RemoveWhere(h => !IsWindow(h));
        shownSet.RemoveWhere(h => !IsWindow(h));
        EnumWindows((h, l) =>
        {
            if (!IsWindowVisible(h)) return true;
            uint pid; GetWindowThreadProcessId(h, out pid);
            KeyValuePair<uint, string> p;
            if (!procs.TryGetValue(pid, out p) || p.Key != minerPid || !(p.Value == "msedge.exe" || p.Value == "chrome.exe" || p.Value == "chromium.exe")) return true;
            RECT r; GetWindowRect(h, out r);
            int ex = GetWindowLong(h, GWL_EXSTYLE);
            if (!showBrowser)
            {
                if (!tucked.Contains(h))
                {
                    // Re-showing is needed for the taskbar to notice the new style.
                    ShowWindow(h, SW_HIDE);
                    SetWindowLong(h, GWL_EXSTYLE, (ex | WS_EX_TOOLWINDOW) & ~WS_EX_APPWINDOW);
                    ShowWindow(h, SW_SHOWNOACTIVATE);
                    tucked.Add(h);
                    shownSet.Remove(h);
                }
                if (r.Left > OffscreenX + 2000) SetWindowPos(h, IntPtr.Zero, OffscreenX, OffscreenX, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
            }
            else if (!shownSet.Contains(h))
            {
                ShowWindow(h, SW_HIDE);
                SetWindowLong(h, GWL_EXSTYLE, (ex & ~WS_EX_TOOLWINDOW) | WS_EX_APPWINDOW);
                if (r.Left <= OffscreenX + 2000) SetWindowPos(h, IntPtr.Zero, 80, 80, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_FRAMECHANGED);
                ShowWindow(h, SW_SHOWNORMAL);
                SetForegroundWindow(h);
                shownSet.Add(h);
                tucked.Remove(h);
            }
            return true;
        }, IntPtr.Zero);
    }
    readonly HashSet<IntPtr> shownSet = new HashSet<IntPtr>();
}
