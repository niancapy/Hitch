using System.ComponentModel;
using System.Globalization;
using System.Runtime.InteropServices;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;

namespace HitchSetup;

internal sealed partial class Installer
{
    private const string Arp = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\Hitch.";
    private const RegistryValueOptions Raw = RegistryValueOptions.DoNotExpandEnvironmentNames;
#if INSTALLER_TEST
    private static readonly string Home = Environment.GetEnvironmentVariable("HITCH_TEST_HOME")
        ?? throw new InvalidOperationException("Missing fixture home");
    private static string Programs => Path.Combine(Home, "Start");

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
    private static extern int RegLoadAppKey(string file, out SafeRegistryHandle key, int access, int options, int reserved);

    private static RegistryKey OpenUser()
    {
        var error = RegLoadAppKey(Path.Combine(Home, "user.hiv"), out var handle, 0xf003f, 0, 0);
        if (error != 0) throw new Win32Exception(error);
        return RegistryKey.FromHandle(handle, RegistryView.Registry64);
    }
#else
    private static readonly string Home = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
    private static string Programs => Environment.GetFolderPath(Environment.SpecialFolder.Programs);
    private static RegistryKey OpenUser() => RegistryKey.OpenBaseKey(RegistryHive.CurrentUser, RegistryView.Registry64);
#endif
    internal static string DefaultRoot => Path.Combine(Home, "Programs", "Hitch");

    private static string Name(string component) => component switch {
        "desktop" => "Desktop", "cli" => "CLI", "server" => "Server",
        _ => throw new InvalidDataException("未知组件：" + component)
    };

    private bool Registered(RegistryKey user, string component)
    {
        using var key = user.OpenSubKey(Arp + Name(component));
        return key?.GetValue("InstallLocation") is string dir &&
            Path.TrimEndingDirectorySeparator(dir).Equals(root, StringComparison.OrdinalIgnoreCase);
    }

    private void SaveKey(RegistryKey user, string path)
    {
        using var key = user.OpenSubKey(path);
        var previous = key?.GetValueNames().ToDictionary(name => name,
            name => (Value: key.GetValue(name, null, Raw)!, Kind: key.GetValueKind(name)));
        undo.Push(() =>
        {
            using var hive = OpenUser();
            hive.DeleteSubKey(path, false);
            if (previous == null) return;
            using var restored = hive.CreateSubKey(path);
            foreach (var (name, item) in previous) restored.SetValue(name, item.Value, item.Kind);
        });
    }

    private void UpdatePath(RegistryKey user, bool remove)
    {
        using var key = user.CreateSubKey("Environment");
        var original = (string?)key.GetValue("Path", null, Raw);
        var path = original ?? "";
        var bin = Path.Combine(root, "bin");
        var parts = path.Split(';').ToList();
        var index = -1;
        string? next;
        if (remove)
        {
            index = parts.FindLastIndex(item => item.Equals(bin, StringComparison.OrdinalIgnoreCase));
            if (index < 0) return;
            parts.RemoveAt(index);
            next = parts.Count == 0 && state.CreatedPath ? null : string.Join(';', parts);
        }
        else
        {
            if (parts.Any(item => Environment.ExpandEnvironmentVariables(item.Trim().Trim('"')).TrimEnd('\\')
                .Equals(bin, StringComparison.OrdinalIgnoreCase))) return;
            state.AddedPath = true;
            state.CreatedPath = original == null;
            next = path.Length == 0 ? bin : path + ";" + bin;
        }
        var kind = original == null ? RegistryValueKind.ExpandString : key.GetValueKind("Path");
        void Write(RegistryKey target, string? value)
        {
            if (value == null) target.DeleteValue("Path", false);
            else target.SetValue("Path", value, target.GetValue("Path", null, Raw) == null ? kind : target.GetValueKind("Path"));
#if !INSTALLER_TEST
            SendMessageTimeout(0xffff, 0x001a, 0, "Environment", 2, 1000, out _);
#endif
        }
        undo.Push(() =>
        {
            using var hive = OpenUser();
            using var environment = hive.CreateSubKey("Environment");
            var current = (string?)environment.GetValue("Path", null, Raw);
            var entries = string.IsNullOrEmpty(current) ? new List<string>() : current.Split(';').ToList();
            if (remove)
            {
                if (entries.Contains(bin, StringComparer.OrdinalIgnoreCase)) return;
                entries.Insert(Math.Min(index, entries.Count), bin);
            }
            else
            {
                var added = entries.FindIndex(item => item.Equals(bin, StringComparison.OrdinalIgnoreCase));
                if (added < 0) return;
                entries.RemoveAt(added);
            }
            Write(environment, entries.Count == 0 && original == null ? null : string.Join(';', entries));
        });
        Write(key, next);
    }

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern nint SendMessageTimeout(nint window, uint message, nuint wParam, string lParam,
        uint flags, uint timeout, out nuint result);

    private void SaveShortcut(string link)
    {
        CheckLinks(link);
        var previous = File.Exists(link) ? File.ReadAllBytes(link) : null;
        undo.Push(() =>
        {
            if (previous == null) File.Delete(link);
            else File.WriteAllBytes(link, previous);
        });
    }

#if !UNINSTALL
    private void Register()
    {
        using var user = OpenUser();
        var registered = new[] { "desktop", "server", "cli" }.Where(part => Registered(user, part)).ToArray();
        if (!root.Equals(DefaultRoot, StringComparison.OrdinalIgnoreCase) && registered.Length == 0) return;
        if (root.Contains(';')) throw new IOException("无法写入 PATH，安装目录不能包含分号。");
        state.Components.UnionWith(registered);
        UpdatePath(user, false);
        var desktop = Target("desktop/Hitch.exe");
        if (state.Components.Contains("desktop"))
        {
            Directory.CreateDirectory(Programs);
            var link = Path.Combine(Programs, "Hitch.lnk");
            SaveShortcut(link);
            dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell", true)!)!;
            dynamic shortcut = shell.CreateShortcut(link);
            if (File.Exists(link) && !desktop.Equals((string)shortcut.TargetPath, StringComparison.OrdinalIgnoreCase))
                throw new IOException("开始菜单 Hitch 快捷方式指向其他程序：" + link);
            shortcut.TargetPath = desktop;
            shortcut.WorkingDirectory = Path.GetDirectoryName(desktop);
            shortcut.Save();
            state.ShortcutHash = Hash(link);
        }
        var uninstall = Target("Uninstall.exe");
        foreach (var part in state.Components)
        {
            var name = Name(part);
            var path = Arp + name;
            var command = $"\"{uninstall}\" --uninstall {part}";
            var bytes = state.Files.Where(file => file.StartsWith("server/") || file is "bin/hitch-server.cmd" or "Uninstall.exe"
                || ClientFile(file, part)).Select(file => new FileInfo(Target(file))).Where(file => file.Exists).Sum(file => file.Length);
            SaveKey(user, path);
            using var key = user.CreateSubKey(path);
            key.SetValue("DisplayName", "Hitch " + name);
            key.SetValue("DisplayVersion", state.Version);
            key.SetValue("Publisher", "niancapy");
            key.SetValue("InstallLocation", root);
            key.SetValue("DisplayIcon", $"\"{(part == "desktop" ? desktop : uninstall)}\",0");
            key.SetValue("UninstallString", command);
            key.SetValue("QuietUninstallString", command + " --silent");
            key.SetValue("NoModify", 1);
            key.SetValue("NoRepair", 1);
            key.SetValue("InstallDate", DateTime.Now.ToString("yyyyMMdd", CultureInfo.InvariantCulture));
            key.SetValue("EstimatedSize", checked((int)((bytes + 1023) / 1024)));
            key.SetValue("URLInfoAbout", "https://github.com/niancapy/Hitch");
        }
    }
#else
    private void Unregister(string component, bool last)
    {
        using var user = OpenUser();
        var registeredRoot = Registered(user, component);
        if (registeredRoot)
        {
            var path = Arp + Name(component);
            SaveKey(user, path);
            user.DeleteSubKey(path);
        }
        if (!root.Equals(DefaultRoot, StringComparison.OrdinalIgnoreCase) &&
            !state.Components.Any(part => Registered(user, part)) && !registeredRoot) return;
        if (component == "desktop" && state.ShortcutHash != null)
        {
            var link = Path.Combine(Programs, "Hitch.lnk");
            if (File.Exists(link) && Hash(link) == state.ShortcutHash)
            {
                SaveShortcut(link);
                File.Delete(link);
            }
            state.ShortcutHash = null;
        }
        if (last && state.AddedPath) UpdatePath(user, true);
    }
#endif
}
