using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace Hitch;

internal sealed class Workspace : Form
{
    // Legacy pages detect the picker by chrome.webview and may restore a previously selected daemon.
    private const string RemoteStartup = """
        Object.defineProperty(window, '__HITCH_REMOTE__', {value: true});
        if (window.chrome) Reflect.defineProperty(window.chrome, 'webview', {value: undefined});
        if (window === window.top && location.protocol === 'http:') {
            localStorage.removeItem('hitch.connection');
            localStorage.setItem('hitch.runtimes', JSON.stringify({
                active: 'local', profiles: [{id: 'local', name: 'SSH 工作台', url: ''}]
            }));
        }
        """;

    private const string CaptureRemote = """
        origin => {
            if (window !== window.top || location.origin !== origin) return null;
            return {
                Token: localStorage.getItem('hitch.token.' + origin),
                Studio: sessionStorage.getItem('hitch.studio.' + origin)
            };
        }
        """;

    private const string RestoreRemote = """
        (origin, saved) => {
            if (window !== window.top || location.origin !== origin || sessionStorage.getItem('hitch.ssh.restored')) return;
            if (saved.Token !== null) localStorage.setItem('hitch.token.' + origin, saved.Token);
            if (saved.Studio !== null) sessionStorage.setItem('hitch.studio.' + origin, saved.Studio);
            sessionStorage.setItem('hitch.ssh.restored', '1');
        }
        """;

    private sealed record Snapshot(string? Token, string? Studio);
    private sealed class RemoteSession(SshTarget target)
    {
        public SshTarget Target { get; } = target;
        public Guid? InstanceId { get; set; }
        public Snapshot? Saved { get; set; }
    }

    private readonly Panel shell = new() { Dock = DockStyle.Fill, BackColor = Color.FromArgb(248, 249, 251) };
    private readonly Panel rail = new() { Dock = DockStyle.Left, Width = 216, BackColor = Color.FromArgb(242, 244, 247) };
    private readonly Panel workspace = new() { Dock = DockStyle.Fill, BackColor = Color.FromArgb(248, 249, 251) };
    private readonly Panel content = new() { Dock = DockStyle.Fill, Padding = new Padding(12, 0, 12, 12) };
    private readonly Label status = new() {
        Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleCenter, Text = "正在连接 Hitch…",
        BackColor = Color.White, ForeColor = Color.FromArgb(70, 78, 88)
    };
    private readonly ToolStripLabel destination = new();
    private readonly ToolStripButton local = new("连接本机");
    private readonly ToolStripButton retry = new("重新连接") { Enabled = false };
    private readonly ToolStripButton back = new("←") { ToolTipText = "后退", Enabled = false };
    private readonly ToolStripButton forward = new("→") { ToolTipText = "前进", Enabled = false };
    private readonly ToolStripButton refresh = new("↻") { ToolTipText = "刷新", Enabled = false };
    private readonly Button[] navigationButtons;
    private RemoteSession? current;
    private SshTarget? lastSsh;
    private CancellationTokenSource? stop;
    private Task session = Task.CompletedTask;
    private bool closing;
    private CoreWebView2? activeWeb;

    [STAThread]
    private static void Main(string[] args)
    {
        ApplicationConfiguration.Initialize();
        if (Environment.GetEnvironmentVariable("HITCH_DESKTOP_UPDATE_ERROR") is string error)
        {
            Environment.SetEnvironmentVariable("HITCH_DESKTOP_UPDATE_ERROR", null);
            MessageBox.Show(error, "Hitch 桌面端更新失败", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
        Application.Run(new Workspace(args));
    }

    private Workspace(string[] args)
    {
        Text = "Hitch 工作台";
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        StartPosition = FormStartPosition.CenterScreen;
        MinimumSize = new Size(680, 480);
        Size = new Size(1320, 880);
        BackColor = Color.FromArgb(248, 249, 251);
        KeyPreview = true;
        var bar = new ToolStrip {
            Dock = DockStyle.Top, GripStyle = ToolStripGripStyle.Hidden, Padding = new Padding(8, 5, 8, 5),
            BackColor = Color.White, Renderer = new ToolStripProfessionalRenderer(),
            AccessibleName = "工作台连接"
        };
        var ssh = new ToolStripButton("连接 SSH…");
        ssh.Click += (_, _) =>
        {
            using var dialog = new SshDialog(lastSsh);
            if (dialog.ShowDialog(this) == DialogResult.OK) Connect(dialog.Target);
        };
        local.Click += (_, _) => Connect(null);
        retry.Click += (_, _) => Connect(current?.Target);
        back.Click += (_, _) => activeWeb?.GoBack();
        forward.Click += (_, _) => activeWeb?.GoForward();
        refresh.Click += (_, _) => activeWeb?.Reload();
        bar.Items.AddRange([back, forward, refresh, new ToolStripSeparator(), ssh, local, retry, new ToolStripSeparator(), destination]);
        navigationButtons = CreateNavigation();
        content.Controls.Add(status);
        workspace.Controls.Add(content);
        workspace.Controls.Add(bar);
        shell.Controls.Add(workspace);
        shell.Controls.Add(rail);
        Controls.Add(shell);
        Shown += (_, _) =>
        {
            try { Connect(SshTarget.Parse(args)); }
            catch (ArgumentException error) { status.Text = error.Message; }
        };
        FormClosing += async (_, e) =>
        {
            current = null;
            if (session.IsCompleted) return;
            e.Cancel = true;
            if (closing) return;
            closing = true;
            bar.Enabled = false;
            stop?.Cancel();
            await session;
            BeginInvoke(Close);
        };
    }

    private Button[] CreateNavigation()
    {
        var layout = new TableLayoutPanel {
            Dock = DockStyle.Fill, ColumnCount = 1, RowCount = 4, Padding = new Padding(12),
            BackColor = rail.BackColor
        };
        layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 58));
        layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 42));
        layout.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
        layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 52));
        var brand = new Label {
            Dock = DockStyle.Fill, Text = "Hitch\nAgent workspace", Font = new Font("Segoe UI", 11, FontStyle.Bold),
            ForeColor = Color.FromArgb(35, 42, 50), Padding = new Padding(8, 7, 0, 0)
        };
        var workspaceLabel = new Label {
            Dock = DockStyle.Fill, Text = "工作区", Font = new Font("Segoe UI", 8.5f, FontStyle.Bold),
            ForeColor = Color.FromArgb(116, 124, 135), Padding = new Padding(8, 8, 0, 0)
        };
        var items = new FlowLayoutPanel {
            Dock = DockStyle.Fill, FlowDirection = FlowDirection.TopDown, WrapContents = false, AutoScroll = true,
            BackColor = rail.BackColor
        };
        var labels = new[] { "对话", "任务看板", "审批队列", "实时事件", "设置" };
        var buttons = labels.Select((label, index) => {
            var button = new Button {
                Width = 190, Height = 38, Text = $"  {label}", TextAlign = ContentAlignment.MiddleLeft,
                FlatStyle = FlatStyle.Flat, FlatAppearance = { BorderSize = 0 },
                BackColor = index == 0 ? Color.FromArgb(224, 235, 255) : rail.BackColor,
                ForeColor = Color.FromArgb(45, 52, 60), Font = new Font("Segoe UI", 9.5f),
                Margin = new Padding(0, 2, 0, 2), AccessibleName = label, UseVisualStyleBackColor = false
            };
            button.Click += (_, _) => SelectNavigation(index, label);
            items.Controls.Add(button);
            return button;
        }).ToArray();
        var footer = new LinkLabel {
            Dock = DockStyle.Fill, Text = "检查更新", Font = new Font("Segoe UI", 9f),
            LinkColor = Color.FromArgb(69, 82, 103), LinkBehavior = LinkBehavior.HoverUnderline,
            Padding = new Padding(8, 10, 0, 0)
        };
        footer.LinkClicked += async (_, _) =>
        {
            footer.Enabled = false;
            footer.Text = "正在检查更新…";
            try { await CheckUpdate(footer); }
            catch (Exception error)
            {
                MessageBox.Show(this, error.Message, "检查更新失败", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
            finally
            {
                footer.Text = "检查更新";
                footer.Enabled = true;
            }
        };
        layout.Controls.Add(brand, 0, 0);
        layout.Controls.Add(workspaceLabel, 0, 1);
        layout.Controls.Add(items, 0, 2);
        layout.Controls.Add(footer, 0, 3);
        rail.Controls.Add(layout);
        return buttons;
    }

    private sealed record DesktopVersion(string Current, string Latest, bool Available);

    private async Task CheckUpdate(LinkLabel link)
    {
        var desktop = AppContext.BaseDirectory;
        var start = new ProcessStartInfo(Path.GetFullPath(Path.Combine(desktop, "..", "server", "node.exe"))) {
            WorkingDirectory = desktop, UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8
        };
        start.ArgumentList.Add(Path.Combine(desktop, "update.js"));
        using var helper = Process.Start(start)!;
        var errors = helper.StandardError.ReadToEndAsync();
        async Task<string> ReadStep(int seconds)
        {
            var line = await helper.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(seconds));
            if (line != null) return line;
            await helper.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5));
            throw new InvalidOperationException($"更新程序已退出（{helper.ExitCode}）。{(await errors).Trim()}");
        }

        try
        {
            var version = JsonSerializer.Deserialize<DesktopVersion>(await ReadStep(40), JsonSerializerOptions.Web)
                ?? throw new InvalidDataException("无法读取桌面端版本。");
            if (!version.Available)
            {
                MessageBox.Show(this, $"Hitch 桌面端 {version.Current} 已是最新版本。", "检查更新");
                return;
            }
            if (MessageBox.Show(this, $"当前桌面端版本为 {version.Current}。下载并安装 {version.Latest} 后将自动重启桌面端。",
                "更新 Hitch 桌面端", MessageBoxButtons.YesNo, MessageBoxIcon.Question,
                MessageBoxDefaultButton.Button2) != DialogResult.Yes) return;
            link.Text = "正在下载并校验…";
            await helper.StandardInput.WriteLineAsync("download");
            if (await ReadStep(330) != "ready") throw new InvalidDataException("更新程序返回了未知状态。");
            await helper.StandardInput.WriteLineAsync("install");
            Close();
        }
        finally
        {
            helper.StandardInput.Close();
        }
    }

    private void SelectNavigation(int index, string label)
    {
        for (var i = 0; i < navigationButtons.Length; i++)
            navigationButtons[i].BackColor = i == index ? Color.FromArgb(224, 235, 255) : rail.BackColor;
        if (activeWeb == null) return;
        var selector = label == "对话" ? ".new-chat" : label == "设置" ? ".settings-link" : ".nav-item";
        var script = $"Array.from(document.querySelectorAll({JsonSerializer.Serialize(selector)})).find(button => button.textContent?.replace(/\\s/g, '').includes({JsonSerializer.Serialize(label)}))?.click();";
        _ = activeWeb.ExecuteScriptAsync(script);
    }

    private void UpdateBrowserCommands(CoreWebView2 web)
    {
        back.Enabled = web.CanGoBack;
        forward.Enabled = web.CanGoForward;
        refresh.Enabled = true;
    }

    private static void OpenExternal(Uri uri)
    {
        if (uri.Scheme is "http" or "https" && uri.UserInfo.Length == 0)
            Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true });
    }

    private void Connect(SshTarget? target)
    {
        // Only consecutive connections with the same complete SSH settings share a snapshot.
        if (current?.Target != target) current = target == null ? null : new RemoteSession(target);
        stop?.Cancel();
        if (target != null) lastSsh = target;
        local.Visible = target != null;
        local.Text = "断开并返回本机";
        retry.Enabled = true;
        destination.Text = target == null ? "本机" : $"SSH · {target.Host} · 远端服务 {target.RemotePort}";
        Text = target == null ? "Hitch 工作台" : $"Hitch 工作台 — {destination.Text}";
        status.Text = $"正在连接 {destination.Text}…";
        status.Show();
        status.BringToFront();
        stop = new CancellationTokenSource();
        session = RunAsync(session, current, stop);
    }

    private async Task RunAsync(Task previous, RemoteSession? remote, CancellationTokenSource lifetime)
    {
        var token = lifetime.Token;
        try
        {
            await previous;
            token.ThrowIfCancellationRequested();
            await using var connection = new Connection(remote?.Target);
            var home = await connection.OpenAsync(token);
            if (remote != null)
            {
                // A trusted SSH alias can be reassigned to a different machine.
                if (remote.InstanceId != connection.RemoteInstanceId) remote.Saved = null;
                remote.InstanceId = connection.RemoteInstanceId;
            }
            await ShowWorkspace(home, remote, connection, token);
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
        catch (Exception error)
        {
            if (token.IsCancellationRequested) Trace.TraceError(error.ToString());
            else
            {
                var message = error is TimeoutException or OperationCanceledException ? "连接超时。" : error.Message;
                status.Text = $"{destination.Text} 连接失败\n\n{message}\n\n请重新连接或选择其他连接。";
                status.Show();
            }
        }
        finally
        {
            if (stop == lifetime) stop = null;
            activeWeb = null;
            back.Enabled = forward.Enabled = refresh.Enabled = false;
            lifetime.Dispose();
        }
    }

    private async Task ShowWorkspace(Uri home, RemoteSession? remote, Connection connection, CancellationToken token)
    {
        var folder = remote == null ? Path.Combine(Connection.DataRoot, "WebView2") : Path.Combine(Connection.DataRoot, "WebView2-SSH",
            Convert.ToHexString(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(remote.Target))));
        var timeout = TimeSpan.FromSeconds(30);
        var environment = await CoreWebView2Environment.CreateAsync(userDataFolder: folder).WaitAsync(timeout, token);
        if (!Path.TrimEndingDirectorySeparator(environment.UserDataFolder).Equals(folder, StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("WebView2 的用户数据目录被覆盖，无法隔离工作台。");
        using var browser = new WebView2 { Dock = DockStyle.Fill, Visible = false };
        content.Controls.Add(browser);
        var options = environment.CreateCoreWebView2ControllerOptions();
        options.IsInPrivateModeEnabled = remote != null;
        await browser.EnsureCoreWebView2Async(environment, options).WaitAsync(timeout, token);
        var web = browser.CoreWebView2;
        activeWeb = web;
        web.Settings.AreHostObjectsAllowed = false;
        web.Settings.IsWebMessageEnabled = remote == null;
        web.Settings.AreDefaultContextMenusEnabled = true;
        web.Settings.IsStatusBarEnabled = false;
        web.NewWindowRequested += (_, e) =>
        {
            e.Handled = true;
            if (!Uri.TryCreate(e.Uri, UriKind.Absolute, out var uri) || uri.UserInfo.Length != 0) return;
            if (Allowed(uri.AbsoluteUri)) web.Navigate(uri.AbsoluteUri);
            else if (e.IsUserInitiated) OpenExternal(uri);
        };
        bool Allowed(string url) => Uri.TryCreate(url, UriKind.Absolute, out var uri) && uri.UserInfo.Length == 0 &&
            uri.Scheme == home.Scheme && uri.Host == home.Host && uri.Port == home.Port;
        web.NavigationStarting += (_, e) =>
        {
            if (Allowed(e.Uri)) return;
            e.Cancel = true;
            if (e.IsUserInitiated && Uri.TryCreate(e.Uri, UriKind.Absolute, out var uri)) OpenExternal(uri);
        };
        web.HistoryChanged += (_, _) => UpdateBrowserCommands(web);
        browser.KeyDown += (_, e) =>
        {
            if (e.KeyCode == Keys.F5 || e.Control && e.KeyCode == Keys.R)
            {
                e.Handled = e.SuppressKeyPress = true;
                web.Reload();
            }
            else if (e.Control && e.Shift && e.KeyCode == Keys.O)
            {
                e.Handled = e.SuppressKeyPress = true;
                SelectNavigation(0, "对话");
            }
            else if (e.Control && e.KeyCode is >= Keys.D1 and <= Keys.D5)
            {
                e.Handled = e.SuppressKeyPress = true;
                var index = e.KeyCode - Keys.D1;
                SelectNavigation(index, new[] { "对话", "任务看板", "审批队列", "实时事件", "设置" }[index]);
            }
        };
        web.ContextMenuRequested += (_, e) =>
        {
            var deferral = e.GetDeferral();
            e.Handled = true;
            var menu = new ContextMenuStrip { ShowImageMargin = false, ShowCheckMargin = false };
            try
            {
                var target = e.ContextMenuTarget;
                if (target.HasLinkUri && Uri.TryCreate(target.LinkUri, UriKind.Absolute, out var link))
                {
                    var open = new ToolStripMenuItem("打开链接");
                    open.Click += (_, _) =>
                    {
                        if (Allowed(link.AbsoluteUri)) web.Navigate(link.AbsoluteUri);
                        else OpenExternal(link);
                    };
                    menu.Items.Add(open);
                    var copy = new ToolStripMenuItem("复制链接地址");
                    copy.Click += (_, _) => Clipboard.SetText(link.AbsoluteUri);
                    menu.Items.Add(copy);
                    menu.Items.Add(new ToolStripSeparator());
                }

                void AddItems(IList<CoreWebView2ContextMenuItem> items, ToolStripItemCollection destination)
                {
                    foreach (var item in items)
                    {
                        if (item.Kind == CoreWebView2ContextMenuItemKind.Separator)
                        {
                            destination.Add(new ToolStripSeparator());
                            continue;
                        }
                        var native = new ToolStripMenuItem(item.Label.Replace("&", "", StringComparison.Ordinal)) {
                            Enabled = item.IsEnabled, ShortcutKeyDisplayString = item.ShortcutKeyDescription,
                            Checked = item.IsChecked,
                            CheckOnClick = item.Kind is CoreWebView2ContextMenuItemKind.CheckBox or CoreWebView2ContextMenuItemKind.Radio
                        };
                        if (item.Kind == CoreWebView2ContextMenuItemKind.Submenu)
                            AddItems(item.Children, native.DropDownItems);
                        else
                            native.Click += (_, _) => e.SelectedCommandId = item.CommandId;
                        destination.Add(native);
                    }
                }

                AddItems(e.MenuItems, menu.Items);
                if (menu.Items.Count == 0)
                {
                    var reload = new ToolStripMenuItem("刷新");
                    reload.Click += (_, _) => web.Reload();
                    menu.Items.Add(reload);
                }
                menu.Closed += (_, _) =>
                {
                    deferral.Complete();
                    menu.Dispose();
                };
                menu.Show(browser.PointToScreen(e.Location));
            }
            catch
            {
                deferral.Complete();
                menu.Dispose();
                throw;
            }
        };
        string? restoreId = null;
        var origin = JsonSerializer.Serialize(home.GetLeftPart(UriPartial.Authority));
        if (remote == null)
        {
            web.WebMessageReceived += (_, e) =>
            {
                if (token.IsCancellationRequested || !Allowed(e.Source) || e.WebMessageAsJson != "\"pickFolder\"") return;
                // Show modal UI after returning control to WebView2's message loop.
                BeginInvoke(() =>
                {
                    if (token.IsCancellationRequested || browser.IsDisposed) return;
                    using var picker = new FolderBrowserDialog { Description = "选择项目目录", UseDescriptionForTitle = true };
                    if (picker.ShowDialog(this) == DialogResult.OK && !browser.IsDisposed && Allowed(web.Source))
                        web.PostWebMessageAsString(picker.SelectedPath);
                });
            };
        }
        else
        {
            web.FrameNavigationStarting += (_, e) => e.Cancel = !Allowed(e.Uri);
            web.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All, CoreWebView2WebResourceRequestSourceKinds.All);
            web.WebResourceRequested += (_, e) =>
            {
                if (!Allowed(e.Request.Uri))
                    e.Response = environment.CreateWebResourceResponse(null, 403, "Forbidden", "");
            };
            await web.AddScriptToExecuteOnDocumentCreatedAsync(RemoteStartup).WaitAsync(timeout, token);
            if (remote.Saved is { } saved)
            {
                var restore = $"({RestoreRemote})({origin}, {JsonSerializer.Serialize(saved)})";
                restoreId = await web.AddScriptToExecuteOnDocumentCreatedAsync(restore).WaitAsync(timeout, token);
            }
            if (connection.Exited.IsCompleted) throw await connection.ExitErrorAsync(token);
        }

        var ready = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var failure = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        web.ProcessFailed += (_, e) =>
        {
            if (e.ProcessFailedKind is CoreWebView2ProcessFailedKind.BrowserProcessExited or CoreWebView2ProcessFailedKind.RenderProcessExited)
                failure.TrySetResult("工作台浏览器进程已退出。");
        };
        web.NavigationCompleted += (_, e) =>
        {
            if (e.IsSuccess && e.HttpStatusCode < 400) ready.TrySetResult();
            else if (e.WebErrorStatus != CoreWebView2WebErrorStatus.OperationCanceled)
                failure.TrySetResult($"无法加载工作台（{e.HttpStatusCode} · {e.WebErrorStatus}）。请检查服务和 Web 资源。");
        };
        token.ThrowIfCancellationRequested();
        web.Navigate(home.AbsoluteUri);
        Task end = remote == null ? failure.Task : Task.WhenAny(failure.Task, connection.Exited);
        if (await Task.WhenAny(ready.Task, end).WaitAsync(timeout, token) == ready.Task)
        {
            token.ThrowIfCancellationRequested();
            if (remote != null && restoreId != null)
            {
                web.RemoveScriptToExecuteOnDocumentCreated(restoreId);
                remote.Saved = null;
            }
            status.Hide();
            browser.Show();
            browser.Focus();
            UpdateBrowserCommands(web);

            // A reconnect cancels the token. Read the old document before disposing it on either exit path.
            await Task.WhenAny(end, Task.Delay(Timeout.Infinite, token));
            browser.Hide();
            if (remote?.InstanceId != null && current == remote && !failure.Task.IsCompleted)
            {
                try
                {
                    if (Allowed(web.Source))
                    {
                        var json = await web.ExecuteScriptAsync($"({CaptureRemote})({origin})").WaitAsync(TimeSpan.FromSeconds(2));
                        if (current == remote) remote.Saved = JsonSerializer.Deserialize<Snapshot>(json);
                    }
                }
                catch (Exception error) when (error is TimeoutException or COMException or InvalidOperationException or JsonException)
                {
                    Trace.TraceWarning($"无法读取 SSH 工作台缓存：{error.GetType().Name}");
                }
            }
            token.ThrowIfCancellationRequested();
        }
        if (failure.Task.IsCompleted) throw new InvalidOperationException(await failure.Task);
        throw await connection.ExitErrorAsync(token);
    }
}
