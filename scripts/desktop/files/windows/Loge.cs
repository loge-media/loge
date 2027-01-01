// Loge.exe: Loge Desktop's window on Windows. It starts Loge (src/desktop/main.ts "start --window"), shows the panel and the
// player in WebView2, the Edge engine that comes with Windows, and ends Loge when it is closed; opened again before Loge has
// ended, this same window comes back afterwards and starts it anew. Their pages have the bar with
// Watch | Settings themselves (web/src/lib/window-bar.ts). Compiled with the C# compiler every Windows has
// (scripts/desktop/build.ts).
//
//   Loge.exe           open the window, or bring the open one to the front
//   Loge.exe --quit    close the open window and end Loge (the installer, before it replaces the files)
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

static class Program
{
    public static string Root, Data;

    [STAThread]
    static int Main(string[] args)
    {
        Root = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
        string own = Environment.GetEnvironmentVariable("LOGE_DESKTOP_DATA");
        Data = !string.IsNullOrEmpty(own) && Path.IsPathRooted(own) ? own
            : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Loge");
        bool quit = Array.IndexOf(args, "--quit") >= 0;
        string name = "Local\\LogeDesktop-" + Hash(Path.GetFullPath(Data).ToLowerInvariant());
        bool first;
        using (Mutex one = new Mutex(true, name, out first))
        {
            if (!first)
            {
                Signal(name + "-" + (quit ? "quit" : "show"));
                if (!quit) return 0;
                // the installer waits for the window and Loge to be gone, and replaces nothing when they are not
                bool closed;
                try { closed = one.WaitOne(90000); } catch (AbandonedMutexException) { closed = true; }
                return closed ? Loge.Run("stop", 90000).Code : 1;
            }
            if (quit) return Loge.Run("stop", 90000).Code;
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new Window(name));
            return 0;
        }
    }

    static void Signal(string name)
    {
        AllowSetForegroundWindow(-1);
        EventWaitHandle e;
        if (EventWaitHandle.TryOpenExisting(name, out e)) using (e) e.Set();
    }

    [DllImport("user32.dll")] static extern bool AllowSetForegroundWindow(int pid);

    static string Hash(string s)
    {
        using (SHA256 h = SHA256.Create())
            return BitConverter.ToString(h.ComputeHash(Encoding.UTF8.GetBytes(s))).Replace("-", "").Substring(0, 16);
    }
}

/** The command line of Loge itself: node with src/desktop/main.ts. */
static class Loge
{
    public class Result { public int Code; public string Out = "", Err = ""; }

    /** In one job with this window: what it starts goes with the window, also when the window crashes. */
    static readonly IntPtr Job = CreateJob();

    /** runtime\loge-helper.exe; its exit code, -1 when it did not end in time */
    public static int Helper(string cmd, string path)
    {
        ProcessStartInfo si = new ProcessStartInfo(Path.Combine(Program.Root, "runtime", "loge-helper.exe"), cmd + " \"" + (path.EndsWith("\\") ? path + "\\" : path) + "\"");
        si.UseShellExecute = false;
        si.CreateNoWindow = true;
        using (Process p = Process.Start(si))
        {
            if (p.WaitForExit(15000)) return p.ExitCode;
            try { p.Kill(); } catch { }
            return -1;
        }
    }

    /** A line {"progress": {…}} of the launcher, which comes before its answer; null for any other. */
    static Dictionary<string, object> ProgressIn(string line)
    {
        try
        {
            Dictionary<string, object> d = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(line);
            object p;
            return d != null && d.TryGetValue("progress", out p) ? p as Dictionary<string, object> : null;
        }
        catch { return null; }
    }

    /** `progress` gets the lines before the answer, on a thread of its own. */
    public static Result Run(string args, int ms, Action<Dictionary<string, object>> progress = null)
    {
        ProcessStartInfo si = new ProcessStartInfo(Path.Combine(Program.Root, "runtime", "node.exe"),
            "--disable-warning=ExperimentalWarning \"" + Path.Combine(Program.Root, "app", "src", "desktop", "main.ts") + "\" " + args);
        si.UseShellExecute = false;
        si.CreateNoWindow = true;
        si.RedirectStandardOutput = true;
        si.RedirectStandardError = true;
        si.StandardOutputEncoding = Encoding.UTF8;
        si.StandardErrorEncoding = Encoding.UTF8;
        si.WorkingDirectory = Program.Root;
        si.EnvironmentVariables.Remove("NODE_OPTIONS");
        si.EnvironmentVariables.Remove("NODE_PATH");
        si.EnvironmentVariables["NODE_ENV"] = "production";
        Result r = new Result();
        using (Process p = Process.Start(si))
        {
            if (Job != IntPtr.Zero) AssignProcessToJobObject(Job, p.Handle);
            Task<string> err = p.StandardError.ReadToEndAsync();
            // up to its answer; what it started keeps the pipe open, so not up to its end
            Task<string> line = Task.Run(new Func<string>(delegate
            {
                string l;
                while ((l = p.StandardOutput.ReadLine()) != null)
                {
                    Dictionary<string, object> pr = progress != null ? ProgressIn(l) : null;
                    if (pr == null) return l;
                    // the window may be gone already: the answer still counts
                    try { progress(pr); } catch { }
                }
                return "";
            }));
            if (!p.WaitForExit(ms)) { try { p.Kill(); } catch { } r.Code = -1; r.Err = "Loge did not answer in time."; return r; }
            r.Code = p.ExitCode;
            r.Out = line.Wait(2000) ? (line.Result ?? "") : "";
            r.Err = err.Wait(2000) ? err.Result.Trim() : "";
        }
        return r;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct LIMITS
    {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }
    [DllImport("kernel32.dll")] static extern IntPtr CreateJobObject(IntPtr attrs, string name);
    [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int kind, ref LIMITS info, int size);
    [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    static IntPtr CreateJob()
    {
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        LIMITS l = new LIMITS();
        // KILL_ON_JOB_CLOSE; BREAKAWAY_OK, for what the services start as their own (Windows Update of a browser…)
        l.LimitFlags = 0x2000 | 0x800;
        SetInformationJobObject(job, 9, ref l, Marshal.SizeOf(typeof(LIMITS)));
        return job;
    }
}

class Window : Form
{
    static readonly Color Bg = Color.FromArgb(10, 11, 15), Text1 = Color.FromArgb(245, 246, 248);
    readonly WebView2 web = new WebView2();
    /** over a page without Loge's bar (Jellyfin's own, from Settings): the way back */
    readonly Panel bar = new Panel();
    readonly string name;
    string home, player, splash, reopen;
    /** the newest navigation, when it goes to a page of Loge; 0 when it goes to one of this window's own (Splash) */
    ulong newest;
    /** read once: what this window's Loge is (StopArgs) */
    readonly string version = Version();
    int pid;
    /**
     * hidden: closed while Loge started, to come back when it is opened again. again: opened while Loge ends, to start once
     * more afterwards. ready: WebView2 is there, a start can show its page. updating: the tool waits for this process to end
     */
    bool starting, quitting, done, full, hidden, checking, again, ready, updating;
    /** to quit, by the installer; set by the thread that hears it, so that no start gets ahead of it (Ended) */
    volatile bool told;
    /** the start under way: a stop before it has launched Loge would find nothing to stop */
    Task startTask;
    FormWindowState before;
    FormBorderStyle border;

    public Window(string name)
    {
        this.name = name;
        Text = "Loge";
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        BackColor = Bg;
        MinimumSize = new Size(720, 480);
        StartPosition = FormStartPosition.Manual;
        Bounds = Saved();
        web.DefaultBackgroundColor = Bg;
        web.Dock = DockStyle.Fill;
        bar.Dock = DockStyle.Top;
        bar.Height = LogicalToDeviceUnits(40);
        bar.BackColor = Bg;
        bar.Visible = false;
        bar.Controls.Add(BackButton());
        Controls.Add(web);
        Controls.Add(bar);
        splash = File.ReadAllText(Path.Combine(Program.Root, "splash.html"), Encoding.UTF8);
        Listen(name + "-show", delegate
        {
            // Loge ends undisturbed first (OnFormClosing), and stays gone when the installer wants that
            if (quitting) { again = !told; return; }
            ShowAgain();
        });
        Listen(name + "-quit", delegate { Close(); }, delegate { told = true; });
    }

    void ShowAgain()
    {
        hidden = false;
        if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
        Show();
        Activate();
    }

    Button BackButton()
    {
        Button b = new Button();
        b.Text = "\u2039  Loge";
        b.AccessibleName = "Back to Loge";
        b.FlatStyle = FlatStyle.Flat;
        b.FlatAppearance.BorderSize = 0;
        b.FlatAppearance.MouseOverBackColor = Color.FromArgb(26, 28, 34);
        b.FlatAppearance.MouseDownBackColor = Color.FromArgb(36, 38, 46);
        b.ForeColor = Text1;
        b.BackColor = Bg;
        b.Font = new Font("Segoe UI", 10f, FontStyle.Regular);
        b.Size = new Size(LogicalToDeviceUnits(96), LogicalToDeviceUnits(32));
        b.Location = new Point(LogicalToDeviceUnits(12), LogicalToDeviceUnits(4));
        b.Cursor = Cursors.Hand;
        b.Click += delegate { if (home != null) web.CoreWebView2.Navigate(home); };
        return b;
    }

    /** `atOnce` runs on the listening thread, `act` in the window when it gets to it. */
    void Listen(string ev, Action act, Action atOnce = null)
    {
        EventWaitHandle h = new EventWaitHandle(false, EventResetMode.AutoReset, ev);
        Thread t = new Thread(delegate () { while (true) { h.WaitOne(); if (atOnce != null) atOnce(); if (IsHandleCreated) BeginInvoke(act); } });
        t.IsBackground = true;
        t.Start();
    }

    [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int value, int size);

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        int dark = 1;
        DwmSetWindowAttribute(Handle, 20, ref dark, 4); // dark title bar, Windows 10 2004 and later
    }

    protected override async void OnShown(EventArgs e)
    {
        base.OnShown(e);
        CoreWebView2Environment env;
        // WebView2 makes its folder in the data folder; a new data folder must be this user's only before that, as Loge
        // makes it (src/desktop/paths.ts), not with what it would inherit
        if (!Directory.Exists(Program.Data))
        {
            Directory.CreateDirectory(Program.Data);
            Loge.Helper("protect", Program.Data);
        }
        try
        {
            CoreWebView2EnvironmentOptions o = new CoreWebView2EnvironmentOptions("--autoplay-policy=no-user-gesture-required");
            env = await CoreWebView2Environment.CreateAsync(null, Path.Combine(Program.Data, "window"), o);
            await web.EnsureCoreWebView2Async(env);
        }
        catch (WebView2RuntimeNotFoundException)
        {
            MessageBox.Show(this, "Loge needs Microsoft's WebView2, which is part of Windows 11 and of current Windows 10. " +
                "Install it from Microsoft, then open Loge again.", "Loge", MessageBoxButtons.OK, MessageBoxIcon.Information);
            Outside("https://developer.microsoft.com/microsoft-edge/webview2/");
            done = true;
            Close();
            return;
        }
        CoreWebView2Settings s = web.CoreWebView2.Settings;
        s.UserAgent = s.UserAgent + " LogeDesktop/" + version;
        s.IsStatusBarEnabled = false;
        s.IsPasswordAutosaveEnabled = false;
        s.IsGeneralAutofillEnabled = false;
        s.AreDevToolsEnabled = Environment.GetEnvironmentVariable("LOGE_DESKTOP_DEVTOOLS") == "1";
        web.CoreWebView2.NavigationStarting += OnNavigation;
        // frames in a page (a trailer from a video site in Jellyfin) stay web pages, never another kind of link
        web.CoreWebView2.FrameNavigationStarting += delegate (object o, CoreWebView2NavigationStartingEventArgs f) { f.Cancel = !Framed(f.Uri); };
        web.CoreWebView2.NewWindowRequested += OnNewWindow;
        web.CoreWebView2.WebMessageReceived += delegate (object o, CoreWebView2WebMessageReceivedEventArgs m)
        {
            if (m.Source.StartsWith("about:") || m.Source.StartsWith("data:")) { if (m.TryGetWebMessageAsString() == "start") Start(); }
        };
        web.CoreWebView2.ContainsFullScreenElementChanged += delegate { FullScreen(web.CoreWebView2.ContainsFullScreenElement); };
        web.CoreWebView2.PermissionRequested += delegate (object o, CoreWebView2PermissionRequestedEventArgs p) { p.State = CoreWebView2PermissionState.Deny; };
        web.CoreWebView2.SourceChanged += delegate { bar.Visible = !full && Plain(); };
        // Edge's own error page has no way back. The status alone does not tell: a page that gives way to another while it loads
        // is "ConnectionAborted", and one of ours in its place would stop the other, and then itself, without an end. So it has to
        // be Edge's page that is there, whichever navigation brought it: when Edge tries again by itself, it only stays
        bool edges = false;
        web.CoreWebView2.ContentLoading += delegate (object o, CoreWebView2ContentLoadingEventArgs c) { edges = c.IsErrorPage; };
        web.CoreWebView2.NavigationCompleted += delegate (object o, CoreWebView2NavigationCompletedEventArgs n)
        {
            CoreWebView2WebErrorStatus w = n.WebErrorStatus;
            if (!n.IsSuccess && edges && n.NavigationId == newest)
                Splash("failed", "The page does not answer" + (w == CoreWebView2WebErrorStatus.Unknown ? "." : " (" + w + ")."));
        };
        web.CoreWebView2.ProcessFailed += delegate (object o, CoreWebView2ProcessFailedEventArgs f)
        {
            if (f.ProcessFailedKind == CoreWebView2ProcessFailedKind.BrowserProcessExited) return;
            web.Reload();
        };
        ready = true;
        Start();
    }

    static string Version()
    {
        try { return File.ReadAllText(Path.Combine(Program.Root, "version")).Trim(); } catch { return "0"; }
    }

    void Splash(string state, string detail, Dictionary<string, object> more = null)
    {
        Dictionary<string, object> v = more != null ? new Dictionary<string, object>(more) : new Dictionary<string, object>();
        v["state"] = state;
        v["detail"] = detail;
        checking = state == "checking";
        // the serializer writes < as \u003c: nothing in it can end the script
        web.CoreWebView2.NavigateToString(splash.Replace("/*STATE*/ null", new JavaScriptSerializer().Serialize(v)));
        bar.Visible = false;
    }

    /** A new version proves itself: what it waits for, on the page that is there, or on a new one. */
    void Checking(Dictionary<string, object> p)
    {
        if (quitting || !starting) return;
        if (!checking) { Splash("checking", "", p); return; }
        web.CoreWebView2.ExecuteScriptAsync("window.progress && window.progress(" + new JavaScriptSerializer().Serialize(p) + ")");
    }

    void Start()
    {
        if (starting || quitting || updating) return;
        starting = true;
        Splash("starting", "");
        startTask = Task.Run(delegate
        {
            // the first start after an update takes its time: it has to prove itself, or the version before it comes back
            Loge.Result r = Loge.Run("start --window", 900000, delegate (Dictionary<string, object> p) { BeginInvoke((Action)delegate { Checking(p); }); });
            BeginInvoke((Action)delegate { starting = false; Started(r); });
        });
    }

    void Started(Loge.Result r)
    {
        if (quitting) return;
        Dictionary<string, object> w = null;
        try { if (r.Code == 0) w = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(r.Out); } catch { }
        // also when the window was closed meanwhile: the tool it starts brings the version before back
        if (w != null && w.ContainsKey("update")) { Update(w["update"] as Dictionary<string, object>); return; }
        bool up = w != null && w.ContainsKey("open");
        if (up) pid = Convert.ToInt32(w["pid"]);
        // closed while it started: it quits now, and stops this Loge (OnFormClosing)
        if (hidden) { hidden = false; Close(); return; }
        if (!up)
        {
            Splash("failed", r.Err != "" ? r.Err : "exit code " + r.Code);
            return;
        }
        home = (string)w["home"];
        player = (string)w["player"];
        reopen = w.ContainsKey("reopen") ? (string)w["reopen"] : null;
        Watch(pid);
        web.CoreWebView2.Navigate((string)w["open"]);
    }

    /**
     * An update takes over and opens a new window when it is done. Nothing of the program may be in use then, this window
     * included, and what the launcher starts would end with the window's job: so the window starts the tool, outside of it.
     */
    void Update(Dictionary<string, object> u)
    {
        if (u != null && u.ContainsKey("command"))
        {
            StringBuilder args = new StringBuilder();
            foreach (object a in (System.Collections.IEnumerable)u["args"]) args.Append(args.Length > 0 ? " " : "").Append('"').Append((string)a).Append('"');
            ProcessStartInfo si = new ProcessStartInfo((string)u["command"], args.ToString());
            si.UseShellExecute = false;
            si.CreateNoWindow = true;
            si.WorkingDirectory = Program.Data;
            si.EnvironmentVariables.Remove("NODE_OPTIONS");
            si.EnvironmentVariables.Remove("NODE_PATH");
            try { Process.Start(si).Dispose(); }
            catch (Exception e) { Splash("failed", "The update could not be started: " + e.Message); return; }
        }
        updating = true;
        Dictionary<string, object> back = new Dictionary<string, object>();
        if (u != null && u.ContainsKey("back")) back["back"] = u["back"];
        Splash("updating", u != null && u.ContainsKey("version") ? (string)u["version"] : "", back);
        System.Windows.Forms.Timer t = new System.Windows.Forms.Timer();
        t.Interval = 2500; // long enough to read why the window goes
        t.Tick += delegate { t.Stop(); Save(); done = true; Close(); };
        t.Start();
    }

    /** Whether Loge ended to be started again: "Restart and install". */
    bool Reopen()
    {
        try { if (reopen == null || !File.Exists(reopen)) return false; File.Delete(reopen); return true; } catch { return false; }
    }

    /** Loge itself ended: with "Quit" in a terminal, a crash, the end of the session. */
    void Watch(int which)
    {
        try
        {
            Process p = Process.GetProcessById(which);
            p.EnableRaisingEvents = true;
            p.Exited += delegate { BeginInvoke((Action)delegate { if (pid == which && !quitting) { home = player = null; if (Reopen()) Start(); else Splash("stopped", ""); } }); };
        }
        catch (ArgumentException) { Splash("stopped", ""); }
    }

    bool Ours(string uri)
    {
        Uri u;
        if (!Uri.TryCreate(uri, UriKind.Absolute, out u)) return false;
        if (u.Scheme == "about" || u.Scheme == "data") return true;
        return u.Scheme == "http" && u.Host == "127.0.0.1";
    }

    static bool Framed(string uri)
    {
        Uri u;
        return Uri.TryCreate(uri, UriKind.Absolute, out u)
            && (u.Scheme == "https" || u.Scheme == "http" || u.Scheme == "about" || u.Scheme == "data" || u.Scheme == "blob");
    }

    static void Outside(string uri)
    {
        Uri u;
        // only web pages: a link must not start programs on this computer
        if (!Uri.TryCreate(uri, UriKind.Absolute, out u) || (u.Scheme != "https" && u.Scheme != "http")) return;
        try { Process.Start(new ProcessStartInfo(u.AbsoluteUri) { UseShellExecute = true }); } catch { }
    }

    void OnNavigation(object o, CoreWebView2NavigationStartingEventArgs e)
    {
        if (Ours(e.Uri))
        {
            newest = e.Uri.StartsWith("http:") ? e.NavigationId : 0;
            return;
        }
        e.Cancel = true;
        Outside(e.Uri);
    }

    void OnNewWindow(object o, CoreWebView2NewWindowRequestedEventArgs e)
    {
        e.Handled = true;
        if (Ours(e.Uri)) web.CoreWebView2.Navigate(e.Uri);
        else Outside(e.Uri);
    }

    /** A page of another service, not the panel's or the player's. */
    bool Plain()
    {
        string at = web.CoreWebView2.Source;
        return home != null && at.StartsWith("http:") && !at.StartsWith(home) && !at.StartsWith(player);
    }

    void FullScreen(bool on)
    {
        full = on;
        if (on)
        {
            before = WindowState;
            border = FormBorderStyle;
            bar.Visible = false;
            FormBorderStyle = FormBorderStyle.None;
            if (WindowState == FormWindowState.Maximized) WindowState = FormWindowState.Normal; // or the task bar stays
            WindowState = FormWindowState.Maximized;
        }
        else
        {
            FormBorderStyle = border;
            WindowState = before;
            bar.Visible = Plain();
        }
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        if (done) { base.OnFormClosing(e); return; }
        if (e.CloseReason == CloseReason.WindowsShutDown)
        {
            // never in Windows' way: a few seconds for Loge to end in order, what is left ends with the job
            quitting = true;
            Save();
            if (startTask != null) try { startTask.Wait(2000); } catch { }
            Loge.Run(StopArgs(), 4000);
            done = true;
            base.OnFormClosing(e);
            return;
        }
        e.Cancel = true;
        if (quitting) return;
        // while Loge starts, the first start after an update included: hidden until Loge is opened again or the start is over
        if (starting && !told)
        {
            hidden = true;
            Save();
            Hide();
            return;
        }
        quitting = true;
        Save();
        Hide();
        // what plays stops now, not when Loge has ended
        try { web.CoreWebView2.Navigate("about:blank"); } catch { }
        Task first = startTask;
        Task.Run(delegate
        {
            if (first != null) try { first.Wait(); } catch { }
            Loge.Run(StopArgs(), 60000);
            BeginInvoke((Action)Ended);
        });
    }

    /** Loge has ended: this window goes, too, or starts it anew when it was opened meanwhile. It is still the only one. */
    void Ended()
    {
        // done: the session ends
        if (!again || told || done || updating) { done = true; Close(); return; }
        again = quitting = false;
        pid = 0;
        home = player = reopen = null;
        ShowAgain();
        // closed before WebView2 was there: OnShown starts it
        if (ready) Start();
    }

    /** This window's Loge only, and no other that runs by now (#86). */
    string StopArgs()
    {
        return "stop --version \"" + version + "\"" + (pid > 0 ? " --pid " + pid : "");
    }

    string Place { get { return Path.Combine(Program.Data, "window", "place.txt"); } }

    Rectangle Saved()
    {
        Rectangle area = Screen.PrimaryScreen.WorkingArea;
        Rectangle r = new Rectangle(0, 0, Math.Min(1280, area.Width - 80), Math.Min(800, area.Height - 80));
        r.Offset(area.Left + (area.Width - r.Width) / 2, area.Top + (area.Height - r.Height) / 2);
        try
        {
            string[] v = File.ReadAllText(Place).Split(' ');
            Rectangle s = new Rectangle(int.Parse(v[0]), int.Parse(v[1]), int.Parse(v[2]), int.Parse(v[3]));
            // only where a screen is now
            foreach (Screen sc in Screen.AllScreens) if (sc.WorkingArea.IntersectsWith(s)) { if (v.Length > 4 && v[4] == "max") WindowState = FormWindowState.Maximized; return s; }
        }
        catch { }
        return r;
    }

    void Save()
    {
        try
        {
            Rectangle b = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
            File.WriteAllText(Place, b.X + " " + b.Y + " " + b.Width + " " + b.Height + (WindowState == FormWindowState.Maximized ? " max" : ""));
        }
        catch { }
    }
}
