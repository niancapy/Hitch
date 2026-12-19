using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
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

    private readonly Panel content = new() { Dock = DockStyle.Fill };
    private readonly Label status = new() {
        Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleCenter, Text = "正在连接 Hitch…"
    };
    private readonly ToolStripLabel destination = new();
    private readonly ToolStripButton local = new("连接本机");
    private readonly ToolStripButton retry = new("重新连接") { Enabled = false };
    private RemoteSession? current;
    private SshTarget? lastSsh;
    private CancellationTokenSource? stop;
    private Task session = Task.CompletedTask;
    private bool closing;

    [STAThread]
    private static void Main(string[] args)
    {
        ApplicationConfiguration.Initialize();
        Application.Run(new Workspace(args));
    }

    private Workspace(string[] args)
    {
        Text = "Hitch 工作台";
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        StartPosition = FormStartPosition.CenterScreen;
        MinimumSize = new Size(680, 480);
        Size = new Size(1320, 880);
        BackColor = Color.White;
        var bar = new ToolStrip {
            Dock = DockStyle.Top, GripStyle = ToolStripGripStyle.Hidden, Padding = new Padding(8, 4, 8, 4),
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
        bar.Items.AddRange([ssh, local, retry, new ToolStripSeparator(), destination]);
        content.Controls.Add(status);
        Controls.AddRange([content, bar]);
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
        web.Settings.AreHostObjectsAllowed = false;
        web.Settings.IsWebMessageEnabled = remote == null;
        web.NewWindowRequested += (_, e) => e.Handled = true;
        bool Allowed(string url) => Uri.TryCreate(url, UriKind.Absolute, out var uri) && uri.UserInfo.Length == 0 &&
            uri.Scheme == home.Scheme && uri.Host == home.Host && uri.Port == home.Port;
        web.NavigationStarting += (_, e) => e.Cancel = !Allowed(e.Uri);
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
