// loge-helper.exe: what Loge Desktop needs from Windows and Node cannot do (src/desktop/proc-windows.ts). Compiled with the
// C# compiler every Windows has (scripts/desktop/build.ts), against .NET Framework 4.
//
//   list                    one line per process this user may ask about: "pid parent started path" (100 ns since 1601)
//   listens PID PORT        exit 0 when that process listens on that TCP port of 127.0.0.1
//   mine CLIENT SERVER      exit 0 when the connection 127.0.0.1:CLIENT -> 127.0.0.1:SERVER is this user's
//   kill PID STARTED ...    end each of these processes that still is the one started then (TerminateProcess)
//   break PID [STARTED]     Ctrl+Break in that process's console, how a console program is asked to end; exit 1 without
//                           sending when others share that console (they would get it, too)
//   protect DIR / private DIR   give the folder an access list for this user only / exit 0 when it has one
//
// Exit code 1 means "no"; 2 and more, that it could not answer (the message is on stderr).
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;

static class Helper
{
    const uint TH32CS_SNAPPROCESS = 2, QUERY_LIMITED = 0x1000, TOKEN_QUERY = 8, TERMINATE = 1;
    const int AF_INET = 2, LISTENERS = 3, CONNECTIONS = 4;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct PROCESSENTRY32
    {
        public uint dwSize, cntUsage, th32ProcessID;
        public IntPtr th32DefaultHeapID;
        public uint th32ModuleID, cntThreads, th32ParentProcessID;
        public int pcPriClassBase;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile;
    }

    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32FirstW(IntPtr snap, ref PROCESSENTRY32 e);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32NextW(IntPtr snap, ref PROCESSENTRY32 e);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageNameW(IntPtr p, uint flags, StringBuilder name, ref int size);
    [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr p, out long created, out long exited, out long kernel, out long user);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr p, uint access, out IntPtr token);
    [DllImport("iphlpapi.dll")] static extern uint GetExtendedTcpTable(IntPtr table, ref int size, bool sort, int af, int kind, uint reserved);
    [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr p, uint code);
    [DllImport("kernel32.dll")] static extern bool FreeConsole();
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool AttachConsole(uint pid);
    [DllImport("kernel32.dll")] static extern bool GenerateConsoleCtrlEvent(uint ev, uint group);
    [DllImport("kernel32.dll")] static extern uint GetConsoleProcessList(uint[] pids, uint count);
    [DllImport("kernel32.dll")] static extern uint GetCurrentProcessId();
    delegate bool CtrlHandler(uint ev);
    [DllImport("kernel32.dll")] static extern bool SetConsoleCtrlHandler(CtrlHandler h, bool add);

    static int Main(string[] a)
    {
        try
        {
            Console.OutputEncoding = new UTF8Encoding(false);
            string cmd = a.Length > 0 ? a[0] : "";
            if (cmd == "list" && a.Length == 1) return List();
            if (cmd == "listens" && a.Length == 3) return Listens(uint.Parse(a[1]), int.Parse(a[2]));
            if (cmd == "mine" && a.Length == 3) return Mine(int.Parse(a[1]), int.Parse(a[2]));
            if (cmd == "break" && (a.Length == 2 || a.Length == 3)) return Break(uint.Parse(a[1]), a.Length == 3 ? long.Parse(a[2]) : 0);
            if (cmd == "kill" && a.Length >= 3 && a.Length % 2 == 1) return Kill(a);
            if (cmd == "protect" && a.Length == 2) return Protect(a[1]);
            if (cmd == "private" && a.Length == 2) return Private(a[1]);
            Console.Error.WriteLine("usage: loge-helper list | listens PID PORT | mine CLIENT SERVER | kill PID STARTED ... | break PID [STARTED] | protect DIR | private DIR");
            return 2;
        }
        catch (Exception e)
        {
            Console.Error.WriteLine(e.Message);
            return 3;
        }
    }

    static int List()
    {
        IntPtr snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snap == new IntPtr(-1)) throw new Exception("no process snapshot: " + Marshal.GetLastWin32Error());
        StringBuilder sb = new StringBuilder();
        try
        {
            PROCESSENTRY32 e = new PROCESSENTRY32();
            e.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32));
            for (bool ok = Process32FirstW(snap, ref e); ok; ok = Process32NextW(snap, ref e))
            {
                string path;
                long started = Started(e.th32ProcessID, out path);
                // the system's own and other users' processes: their times are not ours to read, and not ours to end
                if (started > 0)
                    sb.Append(e.th32ProcessID).Append(' ').Append(e.th32ParentProcessID).Append(' ').Append(started).Append(' ').Append(path).Append('\n');
            }
        }
        finally { CloseHandle(snap); }
        Console.Out.Write(sb.ToString());
        return 0;
    }

    static long Started(uint pid, out string path)
    {
        path = "";
        IntPtr p = OpenProcess(QUERY_LIMITED, false, pid);
        if (p == IntPtr.Zero) return 0;
        try
        {
            StringBuilder name = new StringBuilder(1024);
            int size = name.Capacity;
            if (QueryFullProcessImageNameW(p, 0, name, ref size)) path = name.ToString();
            long created, exited, kernel, user;
            return GetProcessTimes(p, out created, out exited, out kernel, out user) ? created : 0;
        }
        finally { CloseHandle(p); }
    }

    struct Row { public uint State, LocalAddr, LocalPort, RemoteAddr, RemotePort, Pid; }

    /** The IPv4 table: Loge listens on 127.0.0.1 only. */
    static List<Row> Tcp(int kind)
    {
        int size = 0;
        GetExtendedTcpTable(IntPtr.Zero, ref size, false, AF_INET, kind, 0);
        for (int tries = 0; tries < 5; tries++)
        {
            IntPtr buf = Marshal.AllocHGlobal(size);
            try
            {
                uint r = GetExtendedTcpTable(buf, ref size, false, AF_INET, kind, 0);
                if (r == 122) continue; // grew in between
                if (r != 0) throw new Exception("no TCP table: " + r);
                int n = Marshal.ReadInt32(buf);
                List<Row> rows = new List<Row>(n);
                for (int i = 0; i < n; i++)
                {
                    IntPtr at = buf + 4 + i * 24;
                    Row row = new Row();
                    row.State = (uint)Marshal.ReadInt32(at);
                    row.LocalAddr = (uint)Marshal.ReadInt32(at + 4);
                    row.LocalPort = Port(Marshal.ReadInt32(at + 8));
                    row.RemoteAddr = (uint)Marshal.ReadInt32(at + 12);
                    row.RemotePort = Port(Marshal.ReadInt32(at + 16));
                    row.Pid = (uint)Marshal.ReadInt32(at + 20);
                    rows.Add(row);
                }
                return rows;
            }
            finally { Marshal.FreeHGlobal(buf); }
        }
        throw new Exception("the TCP table keeps changing");
    }

    static uint Port(int raw) { return (uint)(((raw & 0xff) << 8) | ((raw >> 8) & 0xff)); }
    const uint LOOPBACK = 0x0100007f; // 127.0.0.1 as the table has it

    static int Listens(uint pid, int port)
    {
        foreach (Row r in Tcp(LISTENERS))
            if (r.Pid == pid && r.LocalPort == port && (r.LocalAddr == LOOPBACK || r.LocalAddr == 0)) return 0;
        return 1;
    }

    static int Mine(int client, int server)
    {
        foreach (Row r in Tcp(CONNECTIONS))
            if (r.LocalAddr == LOOPBACK && r.LocalPort == client && r.RemoteAddr == LOOPBACK && r.RemotePort == server)
                return Owner(r.Pid) == WindowsIdentity.GetCurrent().User ? 0 : 1;
        return 1;
    }

    static SecurityIdentifier Owner(uint pid)
    {
        IntPtr p = OpenProcess(QUERY_LIMITED, false, pid);
        if (p == IntPtr.Zero) return null; // another user's
        try
        {
            IntPtr token;
            if (!OpenProcessToken(p, TOKEN_QUERY, out token)) return null;
            try { using (WindowsIdentity id = new WindowsIdentity(token)) return id.User; }
            finally { CloseHandle(token); }
        }
        finally { CloseHandle(p); }
    }

    static bool Ignore(uint ev) { return true; }

    /** pid -> parent and start time of every process we may ask about */
    static Dictionary<uint, long[]> Tree()
    {
        Dictionary<uint, long[]> tree = new Dictionary<uint, long[]>();
        IntPtr snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snap == new IntPtr(-1)) throw new Exception("no process snapshot: " + Marshal.GetLastWin32Error());
        try
        {
            PROCESSENTRY32 e = new PROCESSENTRY32();
            e.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32));
            for (bool ok = Process32FirstW(snap, ref e); ok; ok = Process32NextW(snap, ref e))
            {
                string path;
                tree[e.th32ProcessID] = new long[] { e.th32ParentProcessID, Started(e.th32ProcessID, out path) };
            }
        }
        finally { CloseHandle(snap); }
        return tree;
    }

    /** whether p was started by root or by one of its descendants; a parent younger than its child is a reused number */
    static bool Below(Dictionary<uint, long[]> tree, uint p, uint root)
    {
        for (int depth = 0; depth < 64; depth++)
        {
            if (p == root) return true;
            long[] me, up;
            if (!tree.TryGetValue(p, out me) || !tree.TryGetValue((uint)me[0], out up)) return false;
            if (me[1] == 0 || up[1] == 0 || up[1] > me[1]) return false;
            p = (uint)me[0];
        }
        return false;
    }

    /** Through one handle: the check and the end are of the same process, whatever number Windows hands out meanwhile. */
    static int Kill(string[] a)
    {
        for (int i = 1; i < a.Length; i += 2)
        {
            IntPtr p = OpenProcess(QUERY_LIMITED | TERMINATE, false, uint.Parse(a[i]));
            if (p == IntPtr.Zero) continue; // gone
            try
            {
                long created, exited, kernel, user;
                if (GetProcessTimes(p, out created, out exited, out kernel, out user) && created == long.Parse(a[i + 1]))
                    TerminateProcess(p, 1);
            }
            finally { CloseHandle(p); }
        }
        return 0;
    }

    static int Break(uint pid, long started)
    {
        // a number that now belongs to another process: not ours to ask
        string path;
        if (started != 0 && Started(pid, out path) != started) return 1;
        FreeConsole();
        // gone, or without a console: nobody to ask; the caller ends it the hard way
        if (!AttachConsole(pid)) return 1;
        // Ctrl+Break goes to everybody in the console. A service Loge started has one of its own; when it shares one (Loge
        // run from a terminal, the tests), the others would end, too, Loge itself among them.
        Dictionary<uint, long[]> tree = Tree();
        uint[] there = new uint[256];
        uint n = GetConsoleProcessList(there, (uint)there.Length);
        uint self = GetCurrentProcessId();
        bool alone = n > 0 && n <= there.Length;
        for (uint i = 0; alone && i < n; i++)
            if (there[i] != self && !Below(tree, there[i], pid)) alone = false;
        if (!alone)
        {
            FreeConsole();
            return 1;
        }
        CtrlHandler keep = Ignore;
        SetConsoleCtrlHandler(keep, true);
        bool sent = GenerateConsoleCtrlEvent(1, 0); // CTRL_BREAK_EVENT, to every process in that console
        System.Threading.Thread.Sleep(200);
        FreeConsole();
        GC.KeepAlive(keep);
        return sent ? 0 : 1;
    }

    static readonly SecurityIdentifier SYSTEM = new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null);
    static readonly SecurityIdentifier ADMINS = new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null);
    static readonly SecurityIdentifier CREATOR = new SecurityIdentifier(WellKnownSidType.CreatorOwnerSid, null);

    static int Protect(string dir)
    {
        SecurityIdentifier me = WindowsIdentity.GetCurrent().User;
        DirectorySecurity s = new DirectorySecurity();
        s.SetOwner(me);
        s.SetAccessRuleProtection(true, false);
        InheritanceFlags all = InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit;
        foreach (SecurityIdentifier who in new[] { me, SYSTEM, ADMINS })
            s.AddAccessRule(new FileSystemAccessRule(who, FileSystemRights.FullControl, all, PropagationFlags.None, AccessControlType.Allow));
        Directory.SetAccessControl(dir, s);
        return Private(dir);
    }

    static int Private(string dir)
    {
        SecurityIdentifier me = WindowsIdentity.GetCurrent().User;
        DirectorySecurity s = Directory.GetAccessControl(dir);
        SecurityIdentifier owner = (SecurityIdentifier)s.GetOwner(typeof(SecurityIdentifier));
        if (owner != me && owner != ADMINS) return 1;
        foreach (FileSystemAccessRule r in s.GetAccessRules(true, true, typeof(SecurityIdentifier)))
        {
            SecurityIdentifier who = (SecurityIdentifier)r.IdentityReference;
            if (r.AccessControlType == AccessControlType.Allow && who != me && who != SYSTEM && who != ADMINS && who != CREATOR) return 1;
        }
        return 0;
    }
}
