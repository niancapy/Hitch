using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

// The owner outlives the launcher. It terminates exactly this job when the
// driver's stdin lease closes, even if all intermediate launchers have exited.
internal static class Job {
    [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern SafeFileHandle CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern SafeFileHandle OpenJobObject(uint access, bool inherit, string name);
    [DllImport("kernel32", SetLastError = true)]
    static extern bool AssignProcessToJobObject(SafeFileHandle job, IntPtr process);
    [DllImport("kernel32", SetLastError = true)]
    static extern bool TerminateJobObject(SafeFileHandle job, uint exitCode);
    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ProcessLimit;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ExtendedLimits {
        public BasicLimits Basic;
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }
    [DllImport("kernel32", SetLastError = true)]
    static extern bool SetInformationJobObject(SafeFileHandle job, int infoClass, ref ExtendedLimits info, int length);
    [StructLayout(LayoutKind.Sequential)]
    struct Accounting {
        public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime;
        public uint PageFaults, TotalProcesses, ActiveProcesses, TerminatedProcesses;
    }
    [DllImport("kernel32", SetLastError = true)]
    static extern bool QueryInformationJobObject(SafeFileHandle job, int infoClass,
        out Accounting info, int length, IntPtr returned);
    [StructLayout(LayoutKind.Sequential)]
    struct StartupInfo {
        public uint Size;
        public IntPtr Reserved, Desktop, Title;
        public uint X, Y, XSize, YSize, XCountChars, YCountChars, FillAttribute, Flags;
        public ushort ShowWindow, Reserved2Size;
        public IntPtr Reserved2, StdInput, StdOutput, StdError;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo {
        public IntPtr Process, Thread;
        public uint ProcessId, ThreadId;
    }
    [DllImport("kernel32", EntryPoint = "CreateProcessW", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcess(string applicationName, StringBuilder commandLine,
        IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, uint creationFlags,
        IntPtr environment, string currentDirectory, ref StartupInfo startupInfo, out ProcessInfo processInfo);
    [DllImport("kernel32", SetLastError = true)]
    static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32", SetLastError = true)]
    static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);
    [DllImport("kernel32")]
    static extern IntPtr GetStdHandle(int which);
    [DllImport("kernel32", SetLastError = true)]
    static extern bool CloseHandle(IntPtr handle);

    static void Check(bool ok) { if (!ok) throw new Win32Exception(); }
    static bool ValidHandle(IntPtr handle) { return handle != IntPtr.Zero && handle != new IntPtr(-1); }

    static int Main(string[] args) {
        try {
            string name = args[0];
            if (args.Length == 1) {
                using (var ready = new EventWaitHandle(false, EventResetMode.ManualReset, name + "-ready"))
                using (var job = CreateJobObject(IntPtr.Zero, name)) {
                    Check(!job.IsInvalid);
                    var limits = new ExtendedLimits();
                    limits.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
                    Check(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(ExtendedLimits))));
                    ready.Set();
                    Console.OpenStandardInput().ReadByte();
                    Check(TerminateJobObject(job, 1));
                    var deadline = Stopwatch.StartNew();
                    Accounting info;
                    do {
                        Check(QueryInformationJobObject(job, 1, out info, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero));
                        if (info.ActiveProcesses == 0) return 0;
                        if (deadline.ElapsedMilliseconds >= 5000) throw new TimeoutException("Windows job did not exit");
                        Thread.Sleep(5);
                    } while (true);
                }
            }
            using (var ready = new EventWaitHandle(false, EventResetMode.ManualReset, name + "-ready")) {
                if (!ready.WaitOne(5000)) throw new TimeoutException("Windows job owner did not start");
            }
            using (var job = OpenJobObject(1, false, name)) {
                Check(!job.IsInvalid);
                Check(AssignProcessToJobObject(job, Process.GetCurrentProcess().Handle));
            }
            // Node already encoded the argv for CreateProcess. Preserve its exact
            // command line from the target onward, including quoting and backslashes.
            string raw = Environment.CommandLine;
            int marker = raw.IndexOf(" " + name + " ", StringComparison.Ordinal);
            if (marker < 0) throw new InvalidOperationException("Missing target command");
            string commandLine = raw.Substring(marker + name.Length + 2);
            IntPtr stdIn = GetStdHandle(-10), stdOut = GetStdHandle(-11), stdErr = GetStdHandle(-12);
            var startup = new StartupInfo {
                Size = (uint)Marshal.SizeOf(typeof(StartupInfo)),
                Flags = 0x00000100u, // STARTF_USESTDHANDLES
                StdInput = stdIn,
                StdOutput = stdOut,
                StdError = stdErr,
            };
            ProcessInfo child;
            Check(CreateProcess(null, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero,
                true, 0x08000000u, IntPtr.Zero, null, ref startup, out child));
            try {
                CloseHandle(child.Thread);
                // The target owns the stdio now. Its EOF must reach the driver
                // even if it closes stdout and stays alive waiting for input.
                if (ValidHandle(stdIn)) Check(CloseHandle(stdIn));
                if (ValidHandle(stdOut) && stdOut != stdIn) Check(CloseHandle(stdOut));
                if (ValidHandle(stdErr) && stdErr != stdIn && stdErr != stdOut) Check(CloseHandle(stdErr));
                Check(WaitForSingleObject(child.Process, 0xFFFFFFFFu) == 0u);
                uint code;
                Check(GetExitCodeProcess(child.Process, out code));
                return unchecked((int)code);
            } finally {
                CloseHandle(child.Process);
            }
        } catch (Exception error) {
            var win = error as Win32Exception;
            Console.Error.WriteLine((win != null && win.NativeErrorCode == 2 ? "ENOENT: " : "Windows job: ") + error.Message);
            return 1;
        }
    }
}
