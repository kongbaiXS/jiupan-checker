# Read-only Windows helper. It never opens file contents. ASCII only.
$ErrorActionPreference = 'Stop'
$src = @'
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading.Tasks;

public static class JpHelper {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern uint GetFileAttributesW(string p);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateFileW(string p, uint access, uint share, IntPtr sa, uint disp, uint flags, IntPtr t);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool DeviceIoControl(IntPtr h, uint code, byte[] i, int il, byte[] o, int ol, out int ret, IntPtr ov);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool GetVolumeNameForVolumeMountPointW(string mp, StringBuilder name, int len);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool GetVolumeInformationW(string root, StringBuilder label, int ll, out uint serial, out uint maxc, out uint flags, StringBuilder fs, int fl);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool GetDiskFreeSpaceExW(string p, out ulong avail, out ulong total, out ulong free);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern uint GetDriveTypeW(string root);
  [DllImport("kernel32.dll")] static extern uint GetLogicalDrives();
  [DllImport("kernel32.dll")] static extern uint SetThreadExecutionState(uint f);
  [DllImport("kernel32.dll")] static extern uint SetErrorMode(uint m);
  static readonly IntPtr Bad = new IntPtr(-1);

  static string Gate(string b64) {
    string p;
    try { p = Encoding.UTF8.GetString(Convert.FromBase64String(b64)); } catch { return "x,-1"; }
    uint a = GetFileAttributesW(p);
    if (a == 0xFFFFFFFF) return "x,-1";
    long usn = -1;
    IntPtr h = CreateFileW(p, 0x80, 7, IntPtr.Zero, 3, 0x02300000, IntPtr.Zero);
    if (h != Bad) {
      try {
        byte[] o = new byte[1024]; int n;
        if (DeviceIoControl(h, 0x900EB, null, 0, o, o.Length, out n, IntPtr.Zero) && n >= 32
            && BitConverter.ToUInt16(o, 4) == 2) usn = BitConverter.ToInt64(o, 24);
      } finally { CloseHandle(h); }
    }
    return a.ToString("x") + "," + usn.ToString();
  }

  static string Vol(char c) {
    string root = c + ":\\";
    uint type = GetDriveTypeW(root);
    if (type == 0 || type == 1) return null;
    string guid = "", fs = "", label = "";
    long total = -1, free = -1; long disk = -1, bus = -1;
    if (type == 4) fs = "REMOTE";
    else {
      StringBuilder g = new StringBuilder(64);
      if (GetVolumeNameForVolumeMountPointW(root, g, 64)) guid = g.ToString().Replace("\\\\?\\", "").TrimEnd('\\');
      StringBuilder l = new StringBuilder(261), f = new StringBuilder(261); uint s, m, fl;
      if (GetVolumeInformationW(root, l, 261, out s, out m, out fl, f, 261)) { label = l.ToString(); fs = f.ToString(); }
      ulong av, to, fr;
      if (GetDiskFreeSpaceExW(root, out av, out to, out fr)) { total = (long)to; free = (long)av; }
      IntPtr h = CreateFileW("\\\\.\\" + c + ":", 0, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
      if (h != Bad) {
        try {
          byte[] o = new byte[1024]; int n;
          if (DeviceIoControl(h, 0x2D1080, null, 0, o, o.Length, out n, IntPtr.Zero) && n >= 12) disk = BitConverter.ToInt32(o, 4);
          if (DeviceIoControl(h, 0x2D1400, new byte[12], 12, o, o.Length, out n, IntPtr.Zero) && n >= 32) bus = BitConverter.ToInt32(o, 28);
        } finally { CloseHandle(h); }
      }
    }
    return c + "," + guid + "," + fs + "," + Convert.ToBase64String(Encoding.UTF8.GetBytes(label)) + "," + total + "," + free + "," + disk + "," + bus;
  }

  // A failing disk can block for minutes. Ask all drives at once and report the silent ones as SLOW.
  static readonly Dictionary<char, Task<string>> Asked = new Dictionary<char, Task<string>>();
  static void Vols(StringBuilder o) {
    uint mask = GetLogicalDrives();
    DateTime end = DateTime.UtcNow.AddSeconds(10);
    List<char> stuck = new List<char>(), fresh = new List<char>();
    for (int i = 0; i < 26; i++) {
      if ((mask & (1u << i)) == 0) continue;
      char c = (char)('A' + i);
      Task<string> old;
      if (Asked.TryGetValue(c, out old) && !old.Wait(300)) { stuck.Add(c); continue; }
      Asked[c] = Task.Factory.StartNew<string>(delegate { try { return Vol(c); } catch { return null; } }, TaskCreationOptions.LongRunning);
      fresh.Add(c);
    }
    foreach (char c in fresh) {
      int left = Math.Max(300, (int)(end - DateTime.UtcNow).TotalMilliseconds);
      if (!Asked[c].Wait(left)) { stuck.Add(c); continue; }
      if (Asked[c].Result != null) o.Append(' ').Append(Asked[c].Result);
    }
    foreach (char c in stuck) o.Append(' ').Append(c).Append(",,SLOW,,-1,-1,-1,-1");
  }

  public static void Run() {
    SetErrorMode(0x8003);
    StreamReader r = new StreamReader(Console.OpenStandardInput(), Encoding.ASCII, false, 65536);
    StreamWriter w = new StreamWriter(Console.OpenStandardOutput(), Encoding.ASCII, 65536);
    w.NewLine = "\n"; w.AutoFlush = false;
    string line;
    while ((line = r.ReadLine()) != null) {
      string[] a = line.Split(' ');
      StringBuilder o = new StringBuilder(a[0]);
      if (a.Length > 1 && a[1] == "V") {
        Vols(o);
      } else if (a.Length > 1 && a[1] == "G") {
        string[] res = new string[a.Length - 2];
        Parallel.For(0, res.Length, new ParallelOptions { MaxDegreeOfParallelism = 8 }, delegate(int i) { res[i] = Gate(a[i + 2]); });
        foreach (string s in res) o.Append(' ').Append(s);
      } else if (a.Length > 2 && a[1] == "K") {
        SetThreadExecutionState(a[2] == "1" ? 0x80000001u : 0x80000000u);
        o.Append(" ok");
      } else o.Append(" ?");
      w.WriteLine(o.ToString());
      w.Flush();
    }
  }
}
'@
Add-Type -TypeDefinition $src
[JpHelper]::Run()
