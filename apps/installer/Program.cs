namespace HitchSetup;

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        var silent = args.Contains("--silent");
        try
        {
            if (silent) Console.OutputEncoding = new System.Text.UTF8Encoding(false);
#if UNINSTALL
            var options = args.Where(arg => arg != "--silent").ToArray();
            if (options is not ["--uninstall", "desktop" or "server" or "cli"] && (silent || args.Length != 0))
                throw new ArgumentException("用法：Uninstall.exe --uninstall desktop|server|cli [--silent]");
            var path = Environment.ProcessPath!;
            if (!Path.GetFileName(path).Equals("Uninstall.exe", StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("请从安装目录运行 Uninstall.exe。");
            var installer = new Installer(Path.GetDirectoryName(path)!) { Silent = silent };
            var result = installer.Run(options.LastOrDefault(), null);
            if (silent) Console.WriteLine(result);
            else if (result != "") Installer.Message(result, 0);
            return 0;
#else
            string? directory = null;
            for (var i = 0; i < args.Length; i++)
            {
                if (args[i] == "--silent") continue;
                if (args[i] != "--dir" || directory != null || ++i == args.Length ||
                    string.IsNullOrWhiteSpace(args[i]) || args[i].StartsWith("--"))
                    throw new ArgumentException("用法：HitchSetup.exe [--silent] [--dir <安装目录>]");
                directory = Path.GetFullPath(args[i]);
            }
            var root = Path.TrimEndingDirectorySeparator(directory ?? Installer.DefaultRoot);
            string Install(IProgress<string>? progress) => new Installer(root).Run(null, progress);
            if (silent)
            {
#if INSTALLER_TEST
                // Exercise the same retry callback as the window, within one process.
                if (Environment.GetEnvironmentVariable("HITCH_TEST_RETRY") == "1")
                {
                    try { Install(null); }
                    catch (InvalidOperationException error) { Console.Error.WriteLine(error.Message); }
                }
#endif
                Console.WriteLine(Install(null));
                return 0;
            }
            ApplicationConfiguration.Initialize();
            return ShowInstaller(root, Install);
#endif
        }
        catch (Exception error)
        {
            if (silent) Console.Error.WriteLine(error.Message);
#if UNINSTALL
            else Installer.Message(error.Message, 16);
#else
            else MessageBox.Show(error.Message, "Hitch 安装失败", MessageBoxButtons.OK, MessageBoxIcon.Error);
#endif
            return 1;
        }
    }

#if !UNINSTALL
    private static int ShowInstaller(string root, Func<IProgress<string>?, string> install)
    {
        var title = "Hitch " + (Installer.Component switch
        {
            "desktop" => "桌面端",
            "cli" => "命令行",
            _ => "本地服务"
        });
        using var form = new Form {
            Text = "安装 " + title, StartPosition = FormStartPosition.CenterScreen, ClientSize = new(480, 238),
            FormBorderStyle = FormBorderStyle.FixedDialog, MaximizeBox = false, BackColor = Color.White,
            Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath)
        };
        var status = new Label {
            Location = new(24, 96), Size = new(432, 44), UseMnemonic = false,
            Text = "将更新本地服务与工作台，并关闭此目录的桌面窗口。请先完成正在运行的任务。"
        };
        var progress = new ProgressBar { Location = new(24, 146), Size = new(432, 8) };
        var button = new Button { Text = "安装", Location = new(352, 178), Size = new(104, 36) };
        form.Controls.AddRange([
            new Label { Text = title, Font = new Font(form.Font.FontFamily, 16, FontStyle.Bold),
                Location = new(22, 20), Size = new(434, 36) },
            new Label { Text = root, Location = new(24, 62), Size = new(432, 26), AutoEllipsis = true, UseMnemonic = false },
            status, progress, button
        ]);
        form.AcceptButton = button;
        var result = 1;
        form.FormClosing += (_, e) => e.Cancel = !button.Enabled;
        button.Click += async (_, _) =>
        {
            if (result == 0) { form.Close(); return; }
            button.Enabled = false;
            progress.Style = ProgressBarStyle.Marquee;
            var updates = new Progress<string>(text => status.Text = text);
            try
            {
                status.Text = await Task.Run(() => install(updates));
                button.Text = "完成";
                result = 0;
            }
            catch (Exception error)
            {
                status.Text = "安装失败，请检查错误信息后重试。";
                MessageBox.Show(form, error.Message, "Hitch 安装失败", MessageBoxButtons.OK, MessageBoxIcon.Error);
                button.Text = "重试";
            }
            progress.Style = ProgressBarStyle.Blocks;
            progress.Value = result == 0 ? 100 : 0;
            button.Enabled = true;
        };
        Application.Run(form);
        return result;
    }
#endif
}
