using System.Diagnostics;
using System.Net.Http.Json;
using System.Net.Sockets;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace Hitch;

internal sealed class Workspace : Form
{
    private static readonly string Data = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Hitch");
    private readonly WebView2 browser = new() { Dock = DockStyle.Fill, Visible = false };
    private readonly Label status = new() {
        Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleCenter, Text = "正在连接 Hitch…"
    };

    [STAThread]
    private static void Main()
    {
        ApplicationConfiguration.Initialize();
        Application.Run(new Workspace());
    }

    private Workspace()
    {
        Text = "Hitch 工作台";
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        StartPosition = FormStartPosition.CenterScreen;
        MinimumSize = new Size(680, 480);
        Size = new Size(1320, 880);
        BackColor = Color.White;
        Controls.AddRange([browser, status]);
        Shown += async (_, _) => await OpenWorkspace();
    }

    private async Task OpenWorkspace()
    {
        try
        {
            var portSetting = Environment.GetEnvironmentVariable("HITCH_PORT")
                ?? (Environment.GetEnvironmentVariable("HITCH_MODE") == "prod" ? "7420" : "7421");
            if (!ushort.TryParse(portSetting, out var port) || port == 0)
                throw new InvalidOperationException("HITCH_PORT 必须在 1 到 65535 之间。");
            var home = new Uri($"http://127.0.0.1:{port}/");
            await Connect(home);
            if (IsDisposed) return;
            var environment = await CoreWebView2Environment.CreateAsync(userDataFolder: Path.Combine(Data, "WebView2"));
            if (IsDisposed) return;
            await browser.EnsureCoreWebView2Async(environment);
            if (IsDisposed) return;
            var web = browser.CoreWebView2;
            web.Settings.AreHostObjectsAllowed = false;
            web.NewWindowRequested += (_, e) => e.Handled = true;
            web.NavigationStarting += (_, e) => e.Cancel = !home.IsBaseOf(new Uri(e.Uri));
            web.WebMessageReceived += (_, e) =>
            {
                if (!home.IsBaseOf(new Uri(e.Source)) || e.WebMessageAsJson != "\"pickFolder\"") return;
                // Show modal UI after returning control to WebView2's message loop.
                BeginInvoke(() =>
                {
                    using var picker = new FolderBrowserDialog { Description = "选择项目目录", UseDescriptionForTitle = true };
                    if (picker.ShowDialog(this) == DialogResult.OK) web.PostWebMessageAsString(picker.SelectedPath);
                });
            };
            web.NavigationCompleted += (_, e) =>
            {
                if (e.IsSuccess && e.HttpStatusCode < 400)
                {
                    status.Hide();
                    browser.Show();
                    browser.Focus();
                }
                else if (e.WebErrorStatus != CoreWebView2WebErrorStatus.OperationCanceled)
                {
                    BeginInvoke(() => Failure($"无法加载 {home}（{e.HttpStatusCode} · {e.WebErrorStatus}）。请检查 Daemon 和 Web 构建。"));
                }
            };
            web.Navigate(home.AbsoluteUri);
        }
        catch (Exception error)
        {
            if (IsDisposed) Trace.TraceError(error.ToString());
            else Failure(error.Message);
        }
    }

    private void Failure(string message)
    {
        if (MessageBox.Show(this, message, "Hitch 启动失败", MessageBoxButtons.RetryCancel,
            MessageBoxIcon.Error) == DialogResult.Retry) Application.Restart();
        Close();
    }

    private sealed record Health(string Status, int Pid, int Port, int? PendingApprovals);

    private static async Task Connect(Uri home)
    {
        using var http = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false, UseProxy = false })
            { Timeout = TimeSpan.FromSeconds(4) };
        Health? health;
        try
        {
            health = await http.GetFromJsonAsync<Health>(new Uri(home, "health"));
        }
        catch (HttpRequestException error) when (error.InnerException is SocketException { SocketErrorCode: SocketError.ConnectionRefused })
        {
            await StartDaemon();
            health = await http.GetFromJsonAsync<Health>(new Uri(home, "health"));
        }
        if (health is not { Status: "ok", Pid: > 0, PendingApprovals: >= 0 } || health.Port != home.Port)
            throw new InvalidOperationException($"端口 {home.Port} 未返回有效的 Hitch 服务信息。请检查 HITCH_PORT。");
    }

    private static async Task StartDaemon()
    {
        var root = Path.Combine(AppContext.BaseDirectory, "resources");
        var start = new ProcessStartInfo(Path.Combine(root, "node.exe")) {
            WorkingDirectory = root, UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardError = true, StandardErrorEncoding = System.Text.Encoding.UTF8,
            ArgumentList = { "apps/cli/dist/bin.js", "daemon", "start", "--json" }
        };
        start.Environment.TryAdd("HITCH_RUNTIME_DIR", Path.Combine(Data, "runtime"));
        start.Environment["HITCH_HOST"] = "127.0.0.1";
        using var cli = Process.Start(start)!;
        var error = cli.StandardError.ReadToEndAsync();
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(45));
        try { await cli.WaitForExitAsync(deadline.Token); }
        catch (OperationCanceledException)
        {
            cli.Kill(entireProcessTree: true);
            throw new TimeoutException("Daemon 启动超时，请检查 resources\\.runtime\\daemon.log。");
        }
        if (cli.ExitCode != 0) throw new InvalidOperationException("Daemon 启动失败。\n" + await error);
    }
}
