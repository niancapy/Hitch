using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;

namespace HitchSetup;

internal sealed partial class Installer
{
    private string? port;
    private string? mode;

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool QueryFullProcessImageNameW(nint process, uint flags, StringBuilder name, ref int length);

    [DllImport("ntdll.dll")]
    private static extern int NtQueryInformationProcess(nint handle, int infoClass, nint buffer, int length, out int required);

    [DllImport("shell32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern nint CommandLineToArgvW(string command, out int count);

    [DllImport("kernel32.dll")]
    private static extern nint LocalFree(nint memory);

    private static bool Matches(Process process, string image)
    {
        var length = 32768;
        var name = new StringBuilder(length);
        return QueryFullProcessImageNameW(process.Handle, 0, name, ref length) &&
            SamePath(image, name.ToString());
    }

    private bool DaemonCommand(Process process)
    {
        // ProcessCommandLineInformation returns a UNICODE_STRING on the same open process handle.
        const int size = 65536 + 16;
        var buffer = Marshal.AllocHGlobal(size);
        try
        {
            if (NtQueryInformationProcess(process.Handle, 60, buffer, size, out _) != 0)
                throw new InvalidOperationException("无法核实服务进程命令行。");
            var command = Marshal.PtrToStringUni(Marshal.ReadIntPtr(buffer, 8), (ushort)Marshal.ReadInt16(buffer) / 2);
            var args = CommandLineToArgvW(command, out var count);
            if (args == 0) throw new Win32Exception(Marshal.GetLastWin32Error());
            try
            {
                return count >= 2 && SamePath(Target("server/packages/daemon/dist/cli.js"),
                    Marshal.PtrToStringUni(Marshal.ReadIntPtr(args, IntPtr.Size)));
            }
            finally { LocalFree(args); }
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    private void CloseDesktop()
    {
        var image = Target("desktop/Hitch.exe");
        using var current = Process.GetCurrentProcess();
        foreach (var process in Process.GetProcessesByName("Hitch"))
        using (process)
        {
            try
            {
                if (process.SessionId != current.SessionId || !Matches(process, image)) continue;
                process.CloseMainWindow();
                if (!process.WaitForExit(15000)) throw new TimeoutException("请关闭此目录的 Hitch 桌面端后重试。");
            }
            catch (InvalidOperationException) when (process.HasExited) { /* Window closed during enumeration. */ }
        }
    }

    private JsonElement Service(string helper, string action)
    {
        var (code, output, error) = RunService(helper, action, Directory.Exists(server) ? server : helper);
        // A helper can report its detached child and then hang before exiting.
        JsonElement result = default;
        if (code == 0 || action is "start" or "ensure" && !string.IsNullOrWhiteSpace(output))
        {
            using var document = JsonDocument.Parse(output);
            result = document.RootElement.Clone();
            if (action == "check-upgrade" && result.GetProperty("status").GetString() !=
                (result.GetProperty("running").GetBoolean() ? "ok" : "stopped"))
                throw new InvalidDataException("本机服务运行状态不一致。");
            if (action is "start" or "ensure" && result.GetProperty("status").GetString() == "started")
            {
                var pid = result.GetProperty("pid").GetInt32();
                undo.Push(() => StopService(server, pid, false));
            }
        }
        if (code != 0) throw new InvalidOperationException($"本地服务 {action} 失败（{code}）：{error}");
        return result;
    }

    private void PrepareService(string helper, bool change, bool closeDesktop)
    {
        if (Environment.GetEnvironmentVariable("HITCH_HOST") is not (null or "localhost" or "127.0.0.1" or "::1" or "0.0.0.0" or "::"))
            throw new InvalidOperationException("请使用本机回环地址管理服务。");
        var health = Service(helper, "check-upgrade");
        if (health.GetProperty("running").GetBoolean())
        {
            ValidateService(health, change);
            port = health.GetProperty("port").GetInt32().ToString();
            mode = health.GetProperty("mode").GetString();
        }
        if (closeDesktop) CloseDesktop();
        if (!change) return;
        if (port != null)
            StopService(helper, health.GetProperty("pid").GetInt32(), true, health.GetProperty("instanceId").GetString());
        // A second runtime can have its own daemon.pid. Never wait for a Node updater.
        var image = Target("server/node.exe");
        foreach (var process in Process.GetProcessesByName("node"))
        using (process)
        {
            bool match;
            try { match = Matches(process, image); }
            catch (Win32Exception error) when (error.NativeErrorCode is 5 or 87) { continue; }
            catch (InvalidOperationException) when (process.HasExited) { continue; }
            if (match && DaemonCommand(process))
                throw new InvalidOperationException("此目录还有其他服务进程，请在原数据环境中停止后重试。");
        }
    }

    private void ValidateService(JsonElement health, bool stopping)
    {
        var pid = health.GetProperty("pid").GetInt32();
        var endpoint = health.GetProperty("port").GetInt32();
        if (health.TryGetProperty("external", out var external) && external.GetBoolean() ||
            health.GetProperty("localPid").ValueKind != JsonValueKind.Number ||
            health.GetProperty("localPid").GetInt32() != pid)
            throw new InvalidOperationException($"端口 {endpoint} 上的服务由其他程序或目录启动。请使用原服务的管理工具停止后重试。");
        using var process = Process.GetProcessById(pid);
        if (!Matches(process, Target("server/node.exe")) || !DaemonCommand(process) || process.HasExited)
            throw new InvalidOperationException($"端口 {endpoint} 上的进程属于其他目录或脚本，请使用原服务的管理工具停止后重试。");
        if (!stopping) return;
        if (health.GetProperty("busy").GetBoolean() || health.GetProperty("activeRuns").GetInt32() != 0 ||
            health.GetProperty("queuedRuns").GetInt32() != 0)
            throw new InvalidOperationException("服务仍有运行中或排队的任务，请等待任务完成后重试。");
    }

    private void StopService(string helper, int pid, bool restore, string? instanceId = null)
    {
        using var process = Process.GetProcessById(pid);
        _ = process.Handle;
        var health = Service(helper, "check-upgrade");
        if (!health.GetProperty("running").GetBoolean() || health.GetProperty("pid").GetInt32() != pid ||
            instanceId != null && health.GetProperty("instanceId").GetString() != instanceId || process.HasExited)
            throw new InvalidOperationException("本地服务进程已更换，请重试。");
        ValidateService(health, true);
        var instance = health.GetProperty("instanceId").GetString();
        if (string.IsNullOrWhiteSpace(instance))
            throw new InvalidOperationException("无法确认本地服务实例，请手动停止服务后重试。");
        try
        {
            var (code, output, error) = RunService(helper, "stop", server,
                "--expected-pid", pid.ToString(), "--expected-instance", instance, "--require-idle");
            if (code != 0) throw new InvalidOperationException($"停止服务失败（{code}）：{error}");
            using var response = JsonDocument.Parse(output);
            var stopped = response.RootElement;
            if (stopped.GetProperty("status").GetString() != "stopped" ||
                stopped.GetProperty("alreadyStopped").GetBoolean() && !process.HasExited)
                throw new InvalidDataException("本地服务停止结果与进程状态不一致。");
            if (!process.WaitForExit(12000)) throw new TimeoutException("等待本地服务退出超时。");
        }
        finally
        {
            if (restore && process.HasExited) undo.Push(() => StartService("start"));
        }
        if (Service(helper, "check-upgrade").GetProperty("running").GetBoolean())
            throw new InvalidOperationException("本地服务端口仍被占用。");
    }

    private string StartService(string action)
    {
        var started = Service(server, action);
        var status = started.GetProperty("status").GetString();
        var pid = started.GetProperty("pid").GetInt32();
        if (status != "started" && (action != "ensure" || status != "reused"))
            throw new InvalidDataException("服务未按预期启动。");
        var health = Service(server, "status");
        var endpoint = health.GetProperty("port").GetInt32();
        if (health.GetProperty("status").GetString() != "ok" || health.GetProperty("pid").GetInt32() != pid ||
            started.GetProperty("port").GetInt32() != endpoint || port != null && port != endpoint.ToString())
            throw new InvalidDataException("新服务健康检查失败。");
        ValidateService(health, false);
        return $"本地服务运行正常，端口 {endpoint}。";
    }

    private static void PreventPipeInheritance()
    {
        // Detached processes must not keep the caller's original pipes open after Setup exits.
        const uint HandleFlagInherit = 1;
        foreach (var stream in new[] { -10, -11, -12 })
        {
            var handle = GetStdHandle(stream);
            if (handle != 0 && handle != -1 && !SetHandleInformation(handle, HandleFlagInherit, 0))
                throw new Win32Exception(Marshal.GetLastWin32Error());
        }
    }

    private (int Code, string Output, string Error) RunService(string helper, string action, string workingDirectory,
        params string[] conditions)
    {
        PreventPipeInheritance();
        var start = new ProcessStartInfo(Path.Combine(helper, "node.exe")) {
            WorkingDirectory = workingDirectory, UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardError = true, RedirectStandardOutput = true,
            StandardErrorEncoding = System.Text.Encoding.UTF8, StandardOutputEncoding = System.Text.Encoding.UTF8,
            ArgumentList = { Path.Combine(helper, "service.js"), action }
        };
        // The staged helper needs the final root. A restored older helper may not recognize the flag.
        if (helper != server)
        {
            start.ArgumentList.Add("--target-server-dir");
            start.ArgumentList.Add(server);
        }
        foreach (var condition in conditions) start.ArgumentList.Add(condition);
        start.ArgumentList.Add("--json");
        start.Environment.Remove("HITCH_TARGET_SERVER_DIR");
        start.Environment["HITCH_SERVER_DIR"] = server;
        if (port != null) start.Environment["HITCH_PORT"] = port;
        if (mode != null) start.Environment["HITCH_MODE"] = mode;
        using var command = Process.Start(start)!;
        command.StandardInput.Close();
        var stdout = command.StandardOutput.ReadToEndAsync();
        var stderr = command.StandardError.ReadToEndAsync();
#if INSTALLER_TEST
        const int serviceTimeoutMs = 5_000;
#else
        const int serviceTimeoutMs = 50_000;
#endif
        var timeout = !command.WaitForExit(serviceTimeoutMs);
        if (timeout)
        {
            // Only the helper belongs to this installation, never the shared daemon.
            if (!command.HasExited) command.Kill();
            if (!command.WaitForExit(5000)) throw new TimeoutException("无法结束服务检查进程。");
        }
        if (!Task.WaitAll([stdout, stderr], 5000)) throw new TimeoutException("读取服务状态超时。");
        if (timeout) return (-1, stdout.Result, "本地服务操作超时。" + stderr.Result.Trim());
        return (command.ExitCode, stdout.Result, stderr.Result.Trim());
    }

    [DllImport("kernel32.dll")]
    private static extern nint GetStdHandle(int stream);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetHandleInformation(nint handle, uint mask, uint flags);
}
