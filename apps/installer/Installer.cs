using System.ComponentModel;
using System.Diagnostics;
using System.IO.Compression;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.Win32;

namespace HitchSetup;

internal sealed class Installer(string root, bool register)
{
    private readonly string vaultPrefix = Path.Combine(root, "server", "vault") + Path.DirectorySeparatorChar;
    internal static readonly string Component = typeof(Installer).Assembly.GetCustomAttributes<AssemblyMetadataAttribute>()
        .Single(item => item.Key == "HitchComponent").Value!;

    internal string Install(IProgress<string>? progress)
    {
        Directory.CreateDirectory(root);
        progress?.Report("正在检查安装目录…");
        using var installLock = LockDirectory();
        var server = Path.Combine(root, "server");
        var reuse = Component != "server" && HasServer(server);
        var stage = Path.Combine(root, ".install-" + Guid.NewGuid().ToString("N"));
        var payload = Path.Combine(stage, "payload");
        var undo = new Stack<Action>();
        var cleanup = true;
        string status;
        try
        {
            progress?.Report(reuse ? "已找到本地服务，正在安装客户端…" : "正在解压离线安装文件…");
            using (var zip = typeof(Installer).Assembly.GetManifestResourceStream("payload.zip")!)
                ZipFile.ExtractToDirectory(zip, payload);
            var bundledServer = Path.Combine(payload, "server");
            if (!HasServer(bundledServer) || !HasWeb(bundledServer) ||
                Component == "cli" && !File.Exists(Path.Combine(payload, "cli", "bin.js")) ||
                Component == "desktop" && !File.Exists(Path.Combine(payload, "desktop", "Hitch.exe")))
                throw new InvalidDataException("安装包缺少必要文件。");

            var bin = Directory.CreateDirectory(Path.Combine(payload, "bin")).FullName;
            File.WriteAllText(Path.Combine(bin, "hitch-server.cmd"),
                "@echo off\r\nsetlocal DisableDelayedExpansion\r\n\"%~dp0..\\server\\node.exe\" \"%~dp0..\\server\\service.js\" %*\r\n");
            if (Component == "cli")
                File.WriteAllText(Path.Combine(bin, "hitch.cmd"),
                    "@echo off\r\nsetlocal DisableDelayedExpansion\r\n" +
                    "for %%I in (\"%~dp0..\\server\") do set \"HITCH_SERVER_DIR=%%~fI\"\r\n" +
                    "\"%HITCH_SERVER_DIR%\\node.exe\" \"%~dp0..\\cli\\bin.js\" %*\r\n");

            if (!reuse) Deploy(bundledServer, server, stage, undo);
            else if (!HasWeb(server))
                Deploy(Path.Combine(bundledServer, "apps"), Path.Combine(server, "apps"), stage, undo);
            if (Component != "server") Deploy(Path.Combine(payload, Component), Path.Combine(root, Component), stage, undo);
            Deploy(bin, Path.Combine(root, "bin"), stage, undo);
            progress?.Report("正在连接本地服务，必要时会自动启动…");
            status = EnsureService(server);
        }
        catch (Exception failure)
        {
            try { foreach (var restore in undo) restore(); }
            catch (Exception rollback)
            {
                cleanup = false;
                throw new AggregateException("恢复失败，备份位于 " + stage, failure, rollback);
            }
            throw;
        }
        finally
        {
            if (cleanup && Directory.Exists(stage)) Directory.Delete(stage, true);
        }
        if (register)
        {
            AddToPath();
            if (Component == "desktop") CreateShortcut();
        }
        return status + (register && Component == "desktop" ? "\n可从开始菜单打开 Hitch。" : "\n安装完成。");
    }

    private FileStream LockDirectory()
    {
        var file = Path.Combine(root, ".hitch-install.lock");
        var timer = Stopwatch.StartNew();
        while (true)
        {
            try { return new FileStream(file, FileMode.CreateNew, FileAccess.Write, FileShare.None, 1, FileOptions.DeleteOnClose); }
            catch (IOException) when (File.Exists(file) && timer.Elapsed < TimeSpan.FromSeconds(60))
            {
                Thread.Sleep(150);
            }
        }
    }

    private static bool HasServer(string directory) =>
        new FileInfo(Path.Combine(directory, "node.exe")) is { Exists: true, Length: > 0 } &&
        new FileInfo(Path.Combine(directory, "service.js")) is { Exists: true, Length: > 0 } &&
        new FileInfo(Path.Combine(directory, "packages", "daemon", "dist", "cli.js")) is { Exists: true, Length: > 0 };

    private static bool HasWeb(string server) =>
        new FileInfo(Path.Combine(server, "apps", "web", "dist", "index.html")) is { Exists: true, Length: > 0 };

    private void Deploy(string source, string target, string stage, Stack<Action> undo)
    {
        if (!Directory.Exists(target))
        {
            Directory.CreateDirectory(target);
            undo.Push(() => { if (!Directory.EnumerateFileSystemEntries(target).Any()) Directory.Delete(target); });
        }
        if (File.GetAttributes(target).HasFlag(FileAttributes.ReparsePoint))
            throw new IOException("安装目录包含重定向：" + target);
        foreach (var dir in Directory.GetDirectories(source))
            Deploy(dir, Path.Combine(target, Path.GetFileName(dir)), stage, undo);
        foreach (var file in Directory.GetFiles(source))
        {
            var destination = Path.Combine(target, Path.GetFileName(file));
            if (File.Exists(destination))
            {
                if (File.GetAttributes(destination).HasFlag(FileAttributes.ReparsePoint))
                    throw new IOException("安装文件包含重定向：" + destination);
                // HITCH_VAULT_DIR=./vault can make the bundled vault the user's live workspace.
                if (destination.StartsWith(vaultPrefix, StringComparison.OrdinalIgnoreCase)) continue;
                // Identical binaries can be in use by a running daemon or desktop.
                using (var original = File.OpenRead(destination))
                using (var incoming = File.OpenRead(file))
                    if (original.Length == incoming.Length && SHA256.HashData(original).SequenceEqual(SHA256.HashData(incoming)))
                        continue;
                var backup = Path.Combine(stage, Guid.NewGuid().ToString("N"));
                File.Replace(file, destination, backup);
                undo.Push(() => File.Move(backup, destination, true));
            }
            else
            {
                File.Move(file, destination);
                undo.Push(() => File.Delete(destination));
            }
        }
    }

    private static string EnsureService(string server)
    {
        // Process.Start redirects stdio but can still pass the caller's original pipes to the detached daemon.
        const uint HandleFlagInherit = 1;
        foreach (var stream in new[] { -10, -11, -12 })
        {
            var handle = GetStdHandle(stream);
            if (handle != 0 && handle != -1 && !SetHandleInformation(handle, HandleFlagInherit, 0))
                throw new Win32Exception(Marshal.GetLastWin32Error());
        }
        var start = new ProcessStartInfo(Path.Combine(server, "node.exe")) {
            WorkingDirectory = server, UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardError = true, RedirectStandardOutput = true,
            ArgumentList = { Path.Combine(server, "service.js"), "ensure" }
        };
        start.Environment["HITCH_SERVER_DIR"] = server;
        using var command = Process.Start(start)!;
        command.StandardInput.Close();
        var stdout = command.StandardOutput.ReadToEndAsync();
        var stderr = command.StandardError.ReadToEndAsync();
        if (!command.WaitForExit(50000))
        {
            // Only the ensure helper belongs to this installation, never the shared daemon.
            if (!command.HasExited) command.Kill();
            if (!command.WaitForExit(5000)) throw new TimeoutException("无法结束服务检查进程。");
            throw new TimeoutException("启动本地服务超时。");
        }
        if (!Task.WaitAll([stdout, stderr], 5000)) throw new TimeoutException("读取服务状态超时。");
        if (command.ExitCode != 0)
            throw new InvalidOperationException($"本地服务启动失败（{command.ExitCode}）：{stderr.Result.Trim()}");
        using var result = JsonDocument.Parse(stdout.Result);
        var state = result.RootElement.GetProperty("status").GetString() switch {
            "reused" => "已复用正在运行的本地服务",
            "started" => "已启动本地服务",
            _ => throw new InvalidDataException("本地服务返回了未知状态。")
        };
        return $"{state}，端口 {result.RootElement.GetProperty("port").GetInt32()}。";
    }

    private void CreateShortcut()
    {
        var programs = Environment.GetFolderPath(Environment.SpecialFolder.Programs, Environment.SpecialFolderOption.Create);
        dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell", true)!)!;
        dynamic shortcut = shell.CreateShortcut(Path.Combine(programs, "Hitch.lnk"));
        shortcut.TargetPath = Path.Combine(root, "desktop", "Hitch.exe");
        shortcut.WorkingDirectory = Path.Combine(root, "desktop");
        shortcut.Save();
    }

    private void AddToPath()
    {
        var bin = Path.Combine(root, "bin");
        using var user = Registry.CurrentUser.CreateSubKey("Environment");
        var path = (string)user.GetValue("Path", "", RegistryValueOptions.DoNotExpandEnvironmentNames)!;
        if (path.Split(';').Any(item => Environment.ExpandEnvironmentVariables(item.Trim().Trim('"')).TrimEnd('\\')
            .Equals(bin, StringComparison.OrdinalIgnoreCase))) return;
        user.SetValue("Path", path.Length == 0 ? bin : path.TrimEnd(';') + ";" + bin,
            path.Length == 0 ? RegistryValueKind.ExpandString : user.GetValueKind("Path"));
        SendMessageTimeout(0xffff, 0x001a, 0, "Environment", 2, 1000, out _);
    }

    [DllImport("kernel32.dll")]
    private static extern nint GetStdHandle(int stream);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetHandleInformation(nint handle, uint mask, uint flags);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern nint SendMessageTimeout(nint window, uint message, nuint wParam, string lParam,
        uint flags, uint timeout, out nuint result);
}
