using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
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
    [DllImport("kernel32")]
    static extern IntPtr GetStdHandle(int which);
    [DllImport("kernel32", SetLastError = true)]
    static extern bool CloseHandle(IntPtr handle);

    static void Check(bool ok) { if (!ok) throw new Win32Exception(); }

    static int Main(string[] args) {
        try {
            string name = args[0];
            using (var ready = new EventWaitHandle(false, EventResetMode.ManualReset, name + "-ready")) {
                if (args.Length == 1) {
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
                if (!ready.WaitOne(5000)) throw new TimeoutException("Windows job owner did not start");
                using (var job = OpenJobObject(1, false, name)) {
                    Check(!job.IsInvalid);
                    Check(AssignProcessToJobObject(job, Process.GetCurrentProcess().Handle));
                }
                // Node already encoded the argv for CreateProcess. Preserve its exact
                // argument tail, including quoting of empty strings and backslashes.
                string raw = Environment.CommandLine;
                int afterName = raw.IndexOf(" " + name + " ", StringComparison.Ordinal) + name.Length + 2;
                int tail = afterName;
                bool quoted = false;
                while (tail < raw.Length) {
                    char c = raw[tail];
                    if (c == '"') quoted = !quoted;
                    if (c == ' ' && !quoted) break;
                    ++tail;
                }
                using (var child = Process.Start(new ProcessStartInfo(args[1], raw.Substring(tail).TrimStart(' ')) {
                    UseShellExecute = false, CreateNoWindow = true
                })) {
                    // The target owns the stdio now. Its EOF must reach the driver
                    // even if it closes stdout and stays alive waiting for input.
                    foreach (int id in new int[] { -10, -11, -12 }) {
                        IntPtr handle = GetStdHandle(id);
                        if (handle != IntPtr.Zero && handle != new IntPtr(-1)) Check(CloseHandle(handle));
                    }
                    child.WaitForExit();
                    return child.ExitCode;
                }
            }
        } catch (Exception error) {
            var win = error as Win32Exception;
            Console.Error.WriteLine((win != null && win.NativeErrorCode == 2 ? "ENOENT: " : "Windows job: ") + error.Message);
            return 1;
        }
    }
}
