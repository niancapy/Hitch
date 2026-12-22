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
            trap {
                [IO.File]::WriteAllText($env:HITCH_CLEAN_LOG, "$($_.Exception.Message) $($_.ScriptStackTrace)")
                exit 1
            }
            $file = $env:HITCH_CLEAN_FILE
            $owner = [int]$env:HITCH_CLEAN_PID
            if ($owner -le 0 -or ![IO.Path]::IsPathRooted($file)) { throw 'Invalid cleanup target' }
            $dir = [IO.Path]::GetDirectoryName($file)
            $leaf = [IO.Path]::GetFileName($file)
            if ($leaf -ne 'Uninstall.exe' -and ($leaf -ne 'node.old' -or [IO.Path]::GetFileName($dir) -notmatch '^\.install-[a-f0-9]{32}$')) {
                throw 'Unexpected cleanup filename'
            }
            try { $parent = [Diagnostics.Process]::GetProcessById($owner) }
            catch [ArgumentException] { $parent = $null }
            if ($parent -and !$parent.HasExited) {
                try {
                    if ($parent.StartTime.ToFileTimeUtc() -ne [long]$env:HITCH_CLEAN_START) { throw 'Owner PID reused' }
                    if (!$parent.WaitForExit(60000)) { throw 'Owner did not exit' }
                } catch [InvalidOperationException] { if (!$parent.HasExited) { throw } }
            }
            $timer = [Diagnostics.Stopwatch]::StartNew()
            $deleted = $false
            while ($true) {
                try {
                    if ([IO.File]::GetAttributes($dir) -band [IO.FileAttributes]::ReparsePoint) { throw 'Linked directory' }
                    if (!$deleted) {
                        $lock = [IO.FileStream]::new([IO.Path]::Combine($dir, '.hitch-install.lock'), [IO.FileMode]::CreateNew,
                            [IO.FileAccess]::Write, [IO.FileShare]::None, 1, [IO.FileOptions]::DeleteOnClose)
                        try {
                            if ([IO.File]::Exists([IO.Path]::Combine($dir, '.hitch-installed.json'))) { return }
                            if ([IO.File]::GetAttributes($file) -band [IO.FileAttributes]::ReparsePoint) { throw 'Linked file' }
                            $sha = [Security.Cryptography.SHA256]::Create()
                            $stream = [IO.File]::OpenRead($file)
                            try { $hash = [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '') }
                            finally { $stream.Dispose(); $sha.Dispose() }
                            if ($hash -ne $env:HITCH_CLEAN_HASH) { throw 'Cleanup file changed' }
                            [IO.File]::Delete($file)
                            $deleted = $true
                        } finally { $lock.Dispose() }
                    }
                    if ([IO.Directory]::GetFileSystemEntries($dir).Length -eq 0) { [IO.Directory]::Delete($dir) }
                    return
                } catch [IO.IOException], [UnauthorizedAccessException] {
                    if ($timer.Elapsed.TotalSeconds -ge 30) { throw }
                    [Threading.Thread]::Sleep(150)
                }
            }
            """;
        PreventPipeInheritance();
        using var current = Process.GetCurrentProcess();
        var start = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe"))
        {
            WorkingDirectory = Environment.SystemDirectory, UseShellExecute = false, CreateNoWindow = true,
            ArgumentList = { "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
                "-EncodedCommand", Convert.ToBase64String(Encoding.Unicode.GetBytes(script)) }
        };
        start.Environment["HITCH_CLEAN_PID"] = current.Id.ToString();
        start.Environment["HITCH_CLEAN_START"] = current.StartTime.ToFileTimeUtc().ToString();
        start.Environment["HITCH_CLEAN_FILE"] = file;
        start.Environment["HITCH_CLEAN_HASH"] = Hash(file);
        start.Environment["HITCH_CLEAN_LOG"] = Path.Combine(Path.GetTempPath(), $"Hitch-cleanup-{Guid.NewGuid():N}.log");
        using var cleanup = Process.Start(start) ?? throw new IOException("无法启动卸载清理程序。");
    }
}
