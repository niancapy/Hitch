using System.Diagnostics;
using System.IO.Compression;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace HitchSetup;

internal sealed class Manifest
{
    public string Version { get; set; } = "";
    public HashSet<string> Components { get; set; } = [];
    public HashSet<string> Files { get; set; } = [];
    public Dictionary<string, string> Starters { get; set; } = [];
    public bool AddedPath { get; set; }
    public bool CreatedPath { get; set; }
    public string? ShortcutHash { get; set; }
    [JsonPropertyName("uninstallerSha256")]
    public string? UninstallerSha256 { get; set; }
}

[JsonSerializable(typeof(Manifest))]
internal partial class InstallerJson : JsonSerializerContext;

internal sealed partial class Installer(string root)
{
    private const string Inventory = ".hitch-installed.json";
    private const string Web = "server/apps/web/dist";
    private readonly string stage = Path.Combine(root, ".install-" + Guid.NewGuid().ToString("N"));
    private readonly string server = Path.Combine(root, "server");
    private readonly Stack<Action> undo = new();
    private readonly HashSet<string> prune = [];
    private readonly HashSet<string> protectedDirs = [
        NormalizePath(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Hitch"))
    ];
    private Manifest state = new();

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int GetLongPathNameW(string path, StringBuilder buffer, int size);

    internal static string NormalizePath(string path)
    {
        var full = Path.TrimEndingDirectorySeparator(Path.GetFullPath(path));
        // A new install can have an 8.3 parent followed by directories that do not exist yet.
        var existing = full;
        while (!Path.Exists(existing))
        {
            var parent = Path.GetDirectoryName(existing);
            if (parent == null) return full;
            existing = parent;
        }
        var buffer = new StringBuilder(32768);
        var length = GetLongPathNameW(existing, buffer, buffer.Capacity);
        if (length == 0 || length >= buffer.Capacity) return full;
        return buffer.Append(full.AsSpan(existing.Length)).ToString();
    }

    private static bool SamePath(string expected, string? candidate) =>
        candidate != null && Path.IsPathFullyQualified(candidate) &&
        string.Equals(Path.GetPathRoot(expected), Path.GetPathRoot(candidate), StringComparison.OrdinalIgnoreCase) &&
        expected.Equals(NormalizePath(candidate), StringComparison.OrdinalIgnoreCase);

    internal string Run(string? remove, IProgress<string>? progress)
    {
        foreach (var name in new[] { "HITCH_DATA_DIR", "HITCH_RUNTIME_DIR", "HITCH_VAULT_DIR" })
            if (Environment.GetEnvironmentVariable(name) is { Length: > 0 } dir)
            {
                var absolute = NormalizePath(Path.GetFullPath(dir, server));
                protectedDirs.Add(absolute);
                // The incoming helper runs from staging on first install.
                Environment.SetEnvironmentVariable(name, absolute);
            }
        if (Directory.GetParent(root) == null || SamePath(root, Environment.GetFolderPath(Environment.SpecialFolder.UserProfile))
            || Protected(root))
            throw new IOException("请使用独立的 Hitch 程序目录。");
        CheckLinks(root);
        Directory.CreateDirectory(root);
        using var installLock = LockDirectory();
        var inventory = Target(Inventory);
        if (File.Exists(inventory))
        {
            state = JsonSerializer.Deserialize(File.ReadAllBytes(inventory), InstallerJson.Default.Manifest)
                ?? throw new InvalidDataException("安装清单无效。");
            if (!Version.TryParse(state.Version?.Split('-', '+')[0], out _) || state.Components is not { Count: > 0 } ||
                state.Starters == null || state.Files == null || !state.Files.Contains("Uninstall.exe") ||
                !state.Files.Contains("server/version.json") || !state.Files.Contains("server/packages/daemon/dist/cli.js"))
                throw new InvalidDataException("安装清单无效。");
            foreach (var component in state.Components) Name(component);
            foreach (var file in state.Files)
            {
                if (!Managed(file) || UserData(file)) throw new InvalidDataException("安装清单包含非产品路径：" + file);
                Target(file);
            }
        }
        Directory.CreateDirectory(stage);
        string status;
        try
        {
#if UNINSTALL
            status = Uninstall(remove);
#else
            status = Install(progress);
#endif
        }
        catch (Exception failure)
        {
            List<Exception> errors = [failure];
            foreach (var restore in undo.ToArray())
            {
                try { restore(); }
                catch (Exception error) { errors.Add(error); }
            }
            if (errors.Count == 1)
            {
                try
                {
                    foreach (var dir in prune.OrderByDescending(dir => dir.Length)) DeleteEmpty(dir);
                    Directory.Delete(stage, true);
                }
                catch (Exception error) { errors.Add(error); }
            }
            if (errors.Count > 1) throw new AggregateException("恢复或清理失败，备份位于 " + stage, errors);
            throw;
        }
        foreach (var dir in prune.OrderByDescending(dir => dir.Length))
            DeleteEmpty(dir);
        var oldNode = Path.Combine(stage, "node.old");
        try { Directory.Delete(stage, true); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException && File.Exists(oldNode))
        {
            // An in-app updater may still be executing the renamed Node binary until Setup exits.
            ScheduleCleanup(oldNode);
        }
        return status;
    }

    private bool Protected(string path) => protectedDirs.Any(dir =>
        path.Equals(dir, StringComparison.OrdinalIgnoreCase) ||
        path.StartsWith(Path.EndsInDirectorySeparator(dir) ? dir : dir + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase));

    private static bool UserData(string file) =>
        file.Contains("/WebView2", StringComparison.OrdinalIgnoreCase) ||
        file.Contains(".WebView2/", StringComparison.OrdinalIgnoreCase) ||
        Path.GetExtension(file).Split('-')[0].ToLowerInvariant() is ".db" or ".sqlite" or ".sqlite3";

    private static bool Managed(string file) =>
        file is "Uninstall.exe" or "bin/hitch.cmd" or "bin/hitch-server.cmd" or "server/version.json"
            or "server/service.js" or "server/node.exe" or "server/package.json" ||
        file.StartsWith("desktop/") || file.StartsWith("cli/") || file.StartsWith(Web + "/") ||
        file.StartsWith("server/packages/daemon/");

    private static bool ClientFile(string file, string component) =>
        component != "server" && (file.StartsWith(component + "/") || component == "cli" && file == "bin/hitch.cmd");

    private static void CheckLinks(string path)
    {
        for (string? current = path; current != null; current = Path.GetDirectoryName(current))
        {
            var attributes = new FileInfo(current).Attributes;
            if (attributes != (FileAttributes)(-1) && attributes.HasFlag(FileAttributes.ReparsePoint))
                throw new IOException("安装路径包含重定向：" + current);
        }
    }

    private string Target(string relative)
    {
        if (relative.Contains('\\') || relative.Contains(':') || relative.Split('/').Any(part =>
            part.Length == 0 || part.EndsWith('.') || part.EndsWith(' ')))
            throw new InvalidDataException("安装清单路径无效：" + relative);
        var path = Path.GetFullPath(relative, root);
        CheckLinks(path);
        if (Protected(path) && !relative.StartsWith("server/vault/"))
            throw new IOException("安装文件与用户数据目录重叠：" + path);
        return path;
    }

    private static string Hash(string file)
    {
        using var stream = File.OpenRead(file);
        return Convert.ToHexString(SHA256.HashData(stream));
    }

    private static void DeleteEmpty(string dir)
    {
        if (Directory.Exists(dir) && !Directory.EnumerateFileSystemEntries(dir).Any()) Directory.Delete(dir);
    }

    private void SaveManifest()
    {
        var file = Path.Combine(stage, "inventory");
        File.WriteAllBytes(file, JsonSerializer.SerializeToUtf8Bytes(state, InstallerJson.Default.Manifest));
        var target = Target(Inventory);
        if (!File.Exists(target)) { Deploy(file, target); return; }
        var backup = Path.Combine(stage, "previous");
        File.Replace(file, target, backup);
        undo.Push(() => File.Move(backup, target, true));
    }

    private void Backup(string target)
    {
        if (!File.Exists(target)) return;
        var backup = Path.Combine(stage, target == Path.Combine(server, "node.exe") ? "node.old" : Guid.NewGuid().ToString("N"));
        File.Move(target, backup);
        undo.Push(() => File.Move(backup, target));
        for (var dir = Path.GetDirectoryName(target)!; dir != root; dir = Path.GetDirectoryName(dir)!)
            prune.Add(dir);
    }

    private void Deploy(string file, string target)
    {
        var parent = Path.GetDirectoryName(target)!;
        for (var dir = parent; !Directory.Exists(dir); dir = Path.GetDirectoryName(dir)!)
            prune.Add(dir);
        Directory.CreateDirectory(parent);
        Backup(target);
        File.Move(file, target);
        undo.Push(() => File.Delete(target));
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

#if !UNINSTALL
    internal static readonly string Component = typeof(Installer).Assembly.GetCustomAttributes<AssemblyMetadataAttribute>()
        .Single(item => item.Key == "HitchComponent").Value!;

    private static bool HasServer(string directory) =>
        new FileInfo(Path.Combine(directory, "node.exe")) is { Exists: true, Length: > 0 } &&
        new FileInfo(Path.Combine(directory, "service.js")) is { Exists: true, Length: > 0 } &&
        new FileInfo(Path.Combine(directory, "packages", "daemon", "dist", "cli.js")) is { Exists: true, Length: > 0 };

    private static bool HasWeb(string server) =>
        new FileInfo(Path.Combine(server, "apps", "web", "dist", "index.html")) is { Exists: true, Length: > 0 };

    private bool HasLegacyCli()
    {
        if (!File.Exists(Target("cli/bin.js"))) return false;
        var version = Target("cli/version.json");
        if (File.Exists(version))
        {
            ReadVersion(version);
            return true;
        }
        var package = Target("cli/package.json");
        if (!File.Exists(package)) return false;
        using var json = JsonDocument.Parse(File.ReadAllBytes(package));
        return json.RootElement.TryGetProperty("name", out var name) && name.GetString() == "@hitch/cli";
    }

    private static bool SameFile(string file, string destination)
    {
        using var original = File.OpenRead(destination);
        using var incoming = File.OpenRead(file);
        return original.Length == incoming.Length && SHA256.HashData(original).SequenceEqual(SHA256.HashData(incoming));
    }

    private string Install(IProgress<string>? progress)
    {
        progress?.Report("正在解压离线安装文件…");
        var payload = Path.Combine(stage, "payload");
        using (var zip = typeof(Installer).Assembly.GetManifestResourceStream("payload.zip")
            ?? throw new InvalidDataException("此构建未打包安装文件。"))
            ZipFile.ExtractToDirectory(zip, payload);
        var bundledServer = Path.Combine(payload, "server");
        if (!HasServer(bundledServer) || !HasWeb(bundledServer) || !File.Exists(Path.Combine(payload, "Uninstall.exe")) ||
            Component == "cli" && !File.Exists(Path.Combine(payload, "cli", "bin.js")) ||
            Component == "desktop" && !File.Exists(Path.Combine(payload, "desktop", "Hitch.exe")))
            throw new InvalidDataException("安装包缺少必要文件。");

        var uninstall = Target("Uninstall.exe");
        if (File.Exists(uninstall))
        {
            var info = FileVersionInfo.GetVersionInfo(uninstall);
            if (info.OriginalFilename != "Uninstall.dll" || info.ProductName != "Hitch Uninstaller" ||
                state.UninstallerSha256 is string expected && !expected.Equals(Hash(uninstall), StringComparison.OrdinalIgnoreCase))
                throw new IOException("Uninstall.exe 与其他程序冲突，请使用独立的 Hitch 安装目录。");
        }
        state.UninstallerSha256 = Hash(Path.Combine(payload, "Uninstall.exe"));
        var legacy = !File.Exists(Target(Inventory));
        var version = ReadVersion(Path.Combine(bundledServer, "version.json"));
        var installed = Target("server/version.json");
        var legacyServer = legacy && File.Exists(Target("server/packages/daemon/dist/cli.js")) &&
            (File.Exists(installed) || File.Exists(Target("server/node.exe")));
        if (File.Exists(installed))
        {
            var previous = ReadVersion(installed);
            if (previous != "0.0.0-dev" && version != "0.0.0-dev" && CompareVersions(previous, version) > 0)
                throw new InvalidOperationException($"已安装的服务 {previous} 高于安装包 {version}，无法降级。请使用相同或更新的版本。");
        }
        state.Version = version;
        if (legacy)
        {
            if (File.Exists(Target("desktop/Hitch.exe"))) state.Components.Add("desktop");
            if (HasLegacyCli()) state.Components.Add("cli");
            if (legacyServer && state.Components.Count == 0 && File.Exists(Target("bin/hitch-server.cmd")))
                state.Components.Add("server");
            foreach (var file in new[] { "desktop/Hitch.exe", "desktop/ssh-bridge.js", "desktop/update.js",
                "desktop/version.json", "desktop/package.json", "cli/bin.js", "cli/version.json", "cli/package.json", "bin/hitch.cmd" })
                if (state.Components.Any(part => ClientFile(file, part)) && File.Exists(Target(file))) state.Files.Add(file);
        }
        var bin = Directory.CreateDirectory(Path.Combine(payload, "bin")).FullName;
        File.WriteAllText(Path.Combine(bin, "hitch-server.cmd"),
            "@echo off\r\nsetlocal DisableDelayedExpansion\r\nset HITCH_COMPONENT=server\r\nset \"HITCH_INSTALL_ROOT=%~dp0..\"\r\n\"%~dp0..\\server\\node.exe\" \"%~dp0..\\server\\service.js\" %*\r\n");
        if (Component == "cli")
            File.WriteAllText(Path.Combine(bin, "hitch.cmd"),
                "@echo off\r\nsetlocal DisableDelayedExpansion\r\n" +
                "set HITCH_COMPONENT=cli\r\n" +
                "set \"HITCH_INSTALL_ROOT=%~dp0..\"\r\n" +
                "for %%I in (\"%~dp0..\\server\") do set \"HITCH_SERVER_DIR=%%~fI\"\r\n" +
                "\"%HITCH_SERVER_DIR%\\node.exe\" \"%~dp0..\\cli\\bin.js\" %*\r\n");

        var incoming = Directory.EnumerateFiles(payload, "*", SearchOption.AllDirectories)
            .ToDictionary(file => Path.GetRelativePath(payload, file).Replace('\\', '/'), StringComparer.OrdinalIgnoreCase);
        var obsolete = state.Files.Where(file => (file.StartsWith("server/") || ClientFile(file, Component))
            && !incoming.ContainsKey(file)).ToHashSet(StringComparer.OrdinalIgnoreCase);
        if (legacyServer && File.Exists(Target(Web + "/index.html")))
        {
            // Only Vite script and stylesheet references from the previous entry page establish ownership.
            const string reference = """<!--.*?-->|<(?:script|link)\b[^>]*?\s(?:src|href)\s*=\s*["'](?:\.?/)?(assets/(?:[\w-]+/)*[\w.-]+\.(?:js|css))(?:[?#][^"']*)?["']""";
            var html = File.ReadAllText(Target(Web + "/index.html"));
            foreach (Match match in Regex.Matches(html, reference,
                RegexOptions.Singleline | RegexOptions.IgnoreCase | RegexOptions.NonBacktracking))
            {
                if (!match.Groups[1].Success) continue;
                var relative = Web + "/" + match.Groups[1].Value;
                if (!incoming.ContainsKey(relative) && !UserData(relative)) obsolete.Add(relative);
            }
        }
        var changed = new List<string>();
        foreach (var (relative, source) in incoming)
        {
            var target = Target(relative);
            if (relative.StartsWith("server/vault/"))
            {
                if (Protected(target)) state.Starters.Remove(relative);
                if (File.Exists(target)) continue;
                if (!Protected(target)) state.Starters[relative] = Hash(source);
            }
            else
            {
                if (!Managed(relative) || UserData(relative)) throw new InvalidDataException("未知安装文件：" + relative);
                var exists = File.Exists(target);
                if (exists && relative != "Uninstall.exe")
                {
                    var owned = ClientFile(relative, Component) ? state.Components.Contains(Component) : !legacy || legacyServer;
                    if (!owned) throw new IOException("无法确认现有文件属于 Hitch：" + target);
                }
                state.Files.Add(relative);
                if (exists && SameFile(source, target)) continue;
            }
            changed.Add(relative);
        }
        state.Components.Add(Component);
        var update = changed.Concat(obsolete).Any(file => file.StartsWith("server/") && !file.StartsWith("server/vault/"));
        progress?.Report("正在检查本机服务和桌面窗口…");
        PrepareService(bundledServer, update, Component == "desktop" || update);
        foreach (var relative in obsolete)
        {
            Backup(Target(relative));
            state.Files.Remove(relative);
        }
        foreach (var relative in changed)
        {
            try { Deploy(incoming[relative], Target(relative)); }
            catch (Exception error) when (relative == "server/node.exe" && error is IOException or UnauthorizedAccessException)
            {
                throw new IOException("无法替换 Node.js，请关闭旧应用后直接运行安装包。" + error.Message, error);
            }
        }
        Register();
        SaveManifest();
        progress?.Report("正在验证本地服务…");
        return StartService(update ? "start" : "ensure") + "\n安装完成。";
    }

    private static string ReadVersion(string file)
    {
        using var json = JsonDocument.Parse(File.ReadAllBytes(file));
        var value = json.RootElement.GetProperty("version").GetString()!.TrimStart('v');
        if (!Version.TryParse(value.Split('-', '+')[0], out _)) throw new InvalidDataException("版本号无效：" + value);
        return value;
    }

    private static int CompareVersions(string left, string right)
    {
        var a = left.Split('+')[0].Split('-', 2);
        var b = right.Split('+')[0].Split('-', 2);
        var result = Version.Parse(a[0]).CompareTo(Version.Parse(b[0]));
        if (result != 0) return result;
        if (a.Length == 1 || b.Length == 1) return b.Length.CompareTo(a.Length);
        var x = a[1].Split('.');
        var y = b[1].Split('.');
        for (var i = 0; i < Math.Min(x.Length, y.Length); i++)
        {
            var numberX = int.TryParse(x[i], out var nx);
            var numberY = int.TryParse(y[i], out var ny);
            result = numberX != numberY ? numberY.CompareTo(numberX) :
                numberX ? nx.CompareTo(ny) : string.CompareOrdinal(x[i], y[i]);
            if (result != 0) return result;
        }
        return x.Length.CompareTo(y.Length);
    }
#else
    private string Uninstall(string? requested)
    {
        if (state.Components.Count == 0) throw new InvalidDataException("找不到已安装组件，请先运行安装包修复。");
        var component = ChooseComponent(requested);
        if (component == null) return "";
        if (!state.Components.Remove(component)) throw new InvalidOperationException("此目录未安装 " + Name(component));
        var last = state.Components.Count == 0;
        if (last) PrepareService(server, true, true);
        else if (component == "desktop") CloseDesktop();
        foreach (var file in state.Files.ToArray())
        {
            if (file == "Uninstall.exe" || !last && !ClientFile(file, component)) continue;
            Backup(Target(file));
            state.Files.Remove(file);
        }
        Unregister(component, last);
        if (!last) SaveManifest();
        else
        {
            foreach (var (file, hash) in state.Starters)
            {
                if (!file.StartsWith("server/vault/")) throw new InvalidDataException("初始资产路径无效。");
                var path = Target(file);
                if (!Protected(path) && File.Exists(path) && Hash(path) == hash) Backup(path);
            }
            Backup(Target(Inventory));
            ScheduleCleanup(Target("Uninstall.exe"));
        }
        return "卸载完成。用户数据已保留。";
    }
#endif
}
