using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

namespace HitchSetup;

internal sealed partial class Installer
{
#if UNINSTALL
    internal bool Silent { get; init; }

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int MessageBoxW(nint owner, string text, string caption, uint type);

    internal static int Message(string text, uint type) => MessageBoxW(0, text, "卸载 Hitch", type);

    private string? ChooseComponent(string? requested)
    {
        if (Silent) return requested;
        var list = string.Join("、", state.Components.Select(Name));
        foreach (var part in requested == null ? state.Components.ToArray() : [requested])
        {
            var next = requested == null && state.Components.Count > 1 ? "\n选择“否”查看下一项。" : "";
            var answer = Message($"已安装：{list}\n位置：{root}\n\n确定卸载 Hitch {Name(part)}？\n用户数据默认保留。{next}", 3 | 32 | 256);
            if (answer == 6) return part;
            if (answer == 2) break;
        }
        return null;
    }
#endif

    private static void ScheduleCleanup(string file)
    {
        const string script = """
            $ErrorActionPreference = 'Stop'
            $file = $env:HITCH_CLEAN_FILE
            $owner = [int]$env:HITCH_CLEAN_PID
            if ($owner -le 0 -or ![IO.Path]::IsPathRooted($file)) { exit 1 }
            $dir = [IO.Path]::GetDirectoryName($file)
            $leaf = [IO.Path]::GetFileName($file)
            if ($leaf -ne 'Uninstall.exe' -and ($leaf -ne 'node.old' -or [IO.Path]::GetFileName($dir) -notmatch '^\.install-[a-f0-9]{32}$')) { exit 1 }
            $parent = Get-Process -Id $owner -ErrorAction SilentlyContinue
            if ($parent -and ($parent.StartTime.ToFileTimeUtc() -ne [long]$env:HITCH_CLEAN_START -or !$parent.WaitForExit(60000))) { exit 1 }
            if ((Get-Item -LiteralPath $dir -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { exit 1 }
            $lock = [IO.FileStream]::new((Join-Path $dir '.hitch-install.lock'), [IO.FileMode]::CreateNew,
                [IO.FileAccess]::Write, [IO.FileShare]::None, 1, [IO.FileOptions]::DeleteOnClose)
            try {
                if (Test-Path -LiteralPath (Join-Path $dir '.hitch-installed.json')) { exit 1 }
                if ((Get-Item -LiteralPath $file -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { exit 1 }
                if ((Get-FileHash -LiteralPath $file).Hash -ne $env:HITCH_CLEAN_HASH) { exit 1 }
                for ($i = 0; $i -lt 120; $i++) {
                    try { Remove-Item -LiteralPath $file -Force; break }
                    catch { if ($i -eq 119) { throw }; Start-Sleep -Milliseconds 250 }
                }
            } finally { $lock.Dispose() }
            if ([IO.Directory]::GetFileSystemEntries($dir).Length -eq 0) { [IO.Directory]::Delete($dir) }
            """;
        using var current = Process.GetCurrentProcess();
        var start = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe"))
        {
            WorkingDirectory = Environment.SystemDirectory, UseShellExecute = false, CreateNoWindow = true,
            ArgumentList = { "-NoProfile", "-NonInteractive", "-EncodedCommand", Convert.ToBase64String(Encoding.Unicode.GetBytes(script)) }
        };
        start.Environment["HITCH_CLEAN_PID"] = current.Id.ToString();
        start.Environment["HITCH_CLEAN_START"] = current.StartTime.ToFileTimeUtc().ToString();
        start.Environment["HITCH_CLEAN_FILE"] = file;
        start.Environment["HITCH_CLEAN_HASH"] = Hash(file);
        using var cleanup = Process.Start(start) ?? throw new IOException("无法启动卸载清理程序。");
    }
}
