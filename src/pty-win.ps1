# Zero-dependency Windows ConPTY runner for antigravity-codex-subagent.
# Reads JSON argv array from AGY_PTY_ARGV_JSON and optional cwd from AGY_PTY_CWD,
# clears both before child launch, attaches child to a Kill-On-Job-Close JobObject,
# streams ConPTY output to stdout, and replies to ANSI cursor-position queries (\x1b[6n).

$ErrorActionPreference = "Stop"

$argvJson = [Environment]::GetEnvironmentVariable("AGY_PTY_ARGV_JSON")
$rawCmdLine = [Environment]::GetEnvironmentVariable("AGY_PTY_CMDLINE")
if ([string]::IsNullOrWhiteSpace($argvJson) -and [string]::IsNullOrWhiteSpace($rawCmdLine)) {
  [Console]::Error.WriteLine("AGY_PTY_ARGV_JSON is required.")
  exit 2
}
$cwd = [Environment]::GetEnvironmentVariable("AGY_PTY_CWD")
[Environment]::SetEnvironmentVariable("AGY_PTY_ARGV_JSON", $null)
[Environment]::SetEnvironmentVariable("AGY_PTY_CMDLINE", $null)
[Environment]::SetEnvironmentVariable("AGY_PTY_CWD", $null)

$argv = @()
if (-not [string]::IsNullOrWhiteSpace($argvJson)) {
  $parsed = ConvertFrom-Json -InputObject $argvJson
  foreach ($item in $parsed) { $argv += [string]$item }
}
if ($argv.Count -lt 1 -and [string]::IsNullOrWhiteSpace($rawCmdLine)) {
  [Console]::Error.WriteLine("AGY_PTY_ARGV_JSON must contain at least one element.")
  exit 2
}

$code = @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public static class AgyConPtyRunner {
  private const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
  private const uint CREATE_SUSPENDED = 0x00000004;
  private const int STARTF_USESTDHANDLES = 0x00000100;
  private const int PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = 0x00020016;
  private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
  private const int JobObjectExtendedLimitInformation = 9;
  private const uint INFINITE = 0xFFFFFFFF;

  [StructLayout(LayoutKind.Sequential)]
  private struct COORD { public short X; public short Y; }

  [StructLayout(LayoutKind.Sequential)]
  private struct SECURITY_ATTRIBUTES {
    public int nLength;
    public IntPtr lpSecurityDescriptor;
    public int bInheritHandle;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct STARTUPINFO {
    public int cb;
    public IntPtr lpReserved;
    public IntPtr lpDesktop;
    public IntPtr lpTitle;
    public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow, cbReserved2;
    public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct STARTUPINFOEX {
    public STARTUPINFO StartupInfo;
    public IntPtr lpAttributeList;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct PROCESS_INFORMATION {
    public IntPtr hProcess;
    public IntPtr hThread;
    public int dwProcessId;
    public int dwThreadId;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit;
    public long PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass;
    public uint SchedulingClass;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct IO_COUNTERS {
    public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
    public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
  }

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool CreatePipe(out IntPtr hReadPipe, out IntPtr hWritePipe, ref SECURITY_ATTRIBUTES lpPipeAttributes, int nSize);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern int CreatePseudoConsole(COORD size, IntPtr hInput, IntPtr hOutput, uint dwFlags, out IntPtr phPC);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern void ClosePseudoConsole(IntPtr hPC);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool InitializeProcThreadAttributeList(IntPtr lpAttributeList, int dwAttributeCount, int dwFlags, ref IntPtr lpSize);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool UpdateProcThreadAttribute(IntPtr lpAttributeList, uint dwFlags, IntPtr Attribute, IntPtr lpValue, IntPtr cbSize, IntPtr lpPreviousValue, IntPtr lpReturnSize);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  private static extern bool CreateProcessW(string lpApplicationName, StringBuilder lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFOEX lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern uint ResumeThread(IntPtr hThread);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool CloseHandle(IntPtr hObject);

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  private static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool SetInformationJobObject(IntPtr hJob, int infoType, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION lpJobObjectInfo, uint cbJobObjectInfoLength);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

  private static string QuoteArg(string arg) {
    if (arg == null) return "\"\"";
    if (arg.Length > 0 && arg.IndexOfAny(new[] { ' ', '\t', '\n', '\v', '"' }) < 0) return arg;
    var sb = new StringBuilder();
    sb.Append('"');
    int backslashes = 0;
    foreach (char c in arg) {
      if (c == '\\') { backslashes++; }
      else if (c == '"') { sb.Append('\\', backslashes * 2 + 1).Append('"'); backslashes = 0; }
      else { if (backslashes > 0) { sb.Append('\\', backslashes); backslashes = 0; } sb.Append(c); }
    }
    if (backslashes > 0) sb.Append('\\', backslashes * 2);
    sb.Append('"');
    return sb.ToString();
  }

  private static string BuildCommandLine(string[] argv) {
    var sb = new StringBuilder();
    for (int i = 0; i < argv.Length; i++) {
      if (i > 0) sb.Append(' ');
      sb.Append(QuoteArg(argv[i]));
    }
    return sb.ToString();
  }

  public static int Run(string[] argv, string cwd, string rawCmdLine) {
    var sa = new SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)), bInheritHandle = 0 };
    IntPtr inRead = IntPtr.Zero, inWrite = IntPtr.Zero, outRead = IntPtr.Zero, outWrite = IntPtr.Zero;
    IntPtr hPC = IntPtr.Zero, attrList = IntPtr.Zero, hJob = IntPtr.Zero;
    var pi = new PROCESS_INFORMATION();
    bool assignedToJob = false;

    try {
      if (!CreatePipe(out inRead, out inWrite, ref sa, 0) || !CreatePipe(out outRead, out outWrite, ref sa, 0)) {
        throw new InvalidOperationException("CreatePipe failed: " + Marshal.GetLastWin32Error());
      }
      var size = new COORD { X = 120, Y = 40 };
      int hr = CreatePseudoConsole(size, inRead, outWrite, 0, out hPC);
      if (hr != 0) throw new InvalidOperationException("CreatePseudoConsole failed: 0x" + hr.ToString("X"));

      CloseHandle(inRead); inRead = IntPtr.Zero;
      CloseHandle(outWrite); outWrite = IntPtr.Zero;

      IntPtr lpSize = IntPtr.Zero;
      InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref lpSize);
      attrList = Marshal.AllocHGlobal(lpSize);
      if (!InitializeProcThreadAttributeList(attrList, 1, 0, ref lpSize)) {
        throw new InvalidOperationException("InitializeProcThreadAttributeList failed: " + Marshal.GetLastWin32Error());
      }
      if (!UpdateProcThreadAttribute(attrList, 0, (IntPtr)PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, hPC, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero)) {
        throw new InvalidOperationException("UpdateProcThreadAttribute failed: " + Marshal.GetLastWin32Error());
      }

      var si = new STARTUPINFOEX();
      si.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
      // Detach parent's redirected pipe handles so child binds stdin/stdout/stderr to ConPTY.
      si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
      si.lpAttributeList = attrList;

      hJob = CreateJobObjectW(IntPtr.Zero, null);
      if (hJob != IntPtr.Zero) {
        var jeli = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        jeli.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        SetInformationJobObject(hJob, JobObjectExtendedLimitInformation, ref jeli, (uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION)));
      }

      string built = string.IsNullOrWhiteSpace(rawCmdLine) ? BuildCommandLine(argv) : rawCmdLine;
      var cmdLine = new StringBuilder(built);
      string workDir = string.IsNullOrWhiteSpace(cwd) ? null : cwd;
      if (!CreateProcessW(null, cmdLine, IntPtr.Zero, IntPtr.Zero, false, EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED, IntPtr.Zero, workDir, ref si, out pi)) {
        throw new InvalidOperationException("CreateProcessW failed (" + Marshal.GetLastWin32Error() + "): " + (argv.Length > 0 ? argv[0] : "cmd"));
      }
      if (hJob != IntPtr.Zero) assignedToJob = AssignProcessToJobObject(hJob, pi.hProcess);
      ResumeThread(pi.hThread);

      var inStream = new FileStream(new SafeFileHandle(inWrite, true), FileAccess.Write);
      inWrite = IntPtr.Zero;
      var outStream = new FileStream(new SafeFileHandle(outRead, true), FileAccess.Read);
      outRead = IntPtr.Zero;
      object writeLock = new object();

      var outThread = new Thread(() => {
        var stdout = Console.OpenStandardOutput();
        byte[] buf = new byte[4096];
        byte[] dsrReply = Encoding.ASCII.GetBytes("\x1b[1;1R");
        string dsrTail = "";
        try {
          int n;
          while ((n = outStream.Read(buf, 0, buf.Length)) > 0) {
            stdout.Write(buf, 0, n);
            stdout.Flush();
            string chunk = Encoding.ASCII.GetString(buf, 0, n);
            string combined = dsrTail + chunk;
            if (combined.Contains("\x1b[6n")) {
              dsrTail = "";
              lock (writeLock) { try { inStream.Write(dsrReply, 0, dsrReply.Length); inStream.Flush(); } catch {} }
            } else {
              dsrTail = combined.Length > 3 ? combined.Substring(combined.Length - 3) : combined;
            }
          }
        } catch {}
      }) { IsBackground = true };
      outThread.Start();

      var inThread = new Thread(() => {
        var stdin = Console.OpenStandardInput();
        byte[] buf = new byte[4096];
        try {
          int n;
          while ((n = stdin.Read(buf, 0, buf.Length)) > 0) {
            lock (writeLock) { inStream.Write(buf, 0, n); inStream.Flush(); }
          }
        } catch {}
      }) { IsBackground = true };
      inThread.Start();

      WaitForSingleObject(pi.hProcess, INFINITE);
      uint exitCode = 0;
      GetExitCodeProcess(pi.hProcess, out exitCode);

      ClosePseudoConsole(hPC); hPC = IntPtr.Zero;
      outThread.Join(1500);
      try { inStream.Dispose(); } catch {}
      try { outStream.Dispose(); } catch {}
      return (int)exitCode;
    } finally {
      if (pi.hProcess != IntPtr.Zero && !assignedToJob && WaitForSingleObject(pi.hProcess, 0) != 0) {
        try { TerminateProcess(pi.hProcess, 1); } catch {}
      }
      if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
      if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);
      if (hPC != IntPtr.Zero) ClosePseudoConsole(hPC);
      if (attrList != IntPtr.Zero) { DeleteProcThreadAttributeList(attrList); Marshal.FreeHGlobal(attrList); }
      if (inRead != IntPtr.Zero) CloseHandle(inRead);
      if (inWrite != IntPtr.Zero) CloseHandle(inWrite);
      if (outRead != IntPtr.Zero) CloseHandle(outRead);
      if (outWrite != IntPtr.Zero) CloseHandle(outWrite);
      if (hJob != IntPtr.Zero) CloseHandle(hJob);
    }
  }
}
'@

Add-Type -TypeDefinition $code -Language CSharp
$exitCode = [AgyConPtyRunner]::Run($argv, $cwd, $rawCmdLine)
exit $exitCode
