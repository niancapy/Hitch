using System.Diagnostics;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;

namespace Hitch;

internal sealed class Connection : IAsyncDisposable
{
    public static readonly string DataRoot = Environment.GetEnvironmentVariable("HITCH_DATA_DIR") is { Length: > 0 } path
        ? Path.GetFullPath(path)
        : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Hitch");
    private readonly Process process;
    private readonly Task<string> errors;
    private readonly ushort? requestedPort;
    private readonly bool remote;
    public Task Exited { get; }
    public Guid? RemoteInstanceId { get; private set; }

    private static string ResolveServerDirectory()
    {
        var configured = Environment.GetEnvironmentVariable("HITCH_SERVER_DIR");
        if (!string.IsNullOrWhiteSpace(configured)) return Path.GetFullPath(configured);

        for (var directory = new DirectoryInfo(AppContext.BaseDirectory); directory != null; directory = directory.Parent)
        {
            var candidates = new[] {
                Path.Combine(directory.FullName, "server"),
                Path.Combine(directory.FullName, "dist", "Hitch", "server"),
                directory.FullName,
            };
            foreach (var candidate in candidates)
                if (File.Exists(Path.Combine(candidate, "packages", "daemon", "dist", "cli.js")) &&
                    (File.Exists(Path.Combine(candidate, "service.js")) ||
                     File.Exists(Path.Combine(candidate, "apps", "cli", "dist", "bin.js"))))
                    return candidate;
        }

        return Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..", "server"));
    }

    public Connection(SshTarget? target)
    {
        remote = target != null;
        var server = ResolveServerDirectory();
        var packaged = File.Exists(Path.Combine(server, "service.js"));
        var node = File.Exists(Path.Combine(server, "node.exe")) ? Path.Combine(server, "node.exe") : "node";
        var start = new ProcessStartInfo(node) {
            WorkingDirectory = remote ? AppContext.BaseDirectory : server,
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = remote,
            RedirectStandardOutput = true, StandardOutputEncoding = Encoding.UTF8,
            RedirectStandardError = true, StandardErrorEncoding = Encoding.UTF8
        };
        var args = start.ArgumentList;
        start.Environment["HITCH_DATA_DIR"] = DataRoot;
        if (target == null)
        {
            if (Environment.GetEnvironmentVariable("HITCH_PORT") is string port)
                requestedPort = SshTarget.Port(port, "HITCH_PORT");
            start.Environment["HITCH_HOST"] = "127.0.0.1";
            if (packaged)
            {
                args.Add(Path.Combine(server, "service.js"));
                args.Add("ensure");
            }
            else
            {
                start.Environment.Remove("HITCH_SERVER_DIR");
                args.Add(Path.Combine(server, "apps", "cli", "dist", "bin.js"));
                args.Add("daemon");
                args.Add("start");
            }
            args.Add("--json");
        }
        else
        {
            args.Add(Path.Combine(AppContext.BaseDirectory, "ssh-bridge.js"));
            args.Add("--ssh");
            args.Add(target.Host);
            if (target.SshPort is ushort port)
            {
                args.Add("--ssh-port");
                args.Add(port.ToString());
            }
            args.Add("--remote-port");
            args.Add(target.RemotePort.ToString());
            if (target.Identity != "")
            {
                args.Add("--identity");
                args.Add(target.Identity);
            }
        }
        process = Process.Start(start)!;
        errors = process.StandardError.ReadToEndAsync();
        Exited = process.WaitForExitAsync();
    }

    private static readonly JsonSerializerOptions ServiceJson = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };
    private sealed record Tunnel(string Url, Guid? InstanceId);
    private sealed record ServiceResult(string Status, int Pid, ushort Port);
    private sealed record Health(string Status, int Pid, int Port, int? PendingApprovals);

    public async Task<Uri> OpenAsync(CancellationToken token)
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(token);
        deadline.CancelAfter(TimeSpan.FromSeconds(60));
        var timeout = deadline.Token;
        if (remote)
        {
            // A pending Windows pipe read may outlive its cancellation token.
            var line = await process.StandardOutput.ReadLineAsync().WaitAsync(timeout);
            if (line == null || Exited.IsCompleted)
                throw await ExitErrorAsync(timeout);
            var tunnel = JsonSerializer.Deserialize<Tunnel>(line, ServiceJson);
            if (tunnel == null || !Uri.TryCreate(tunnel.Url, UriKind.Absolute, out var home) || home.Port <= 0 ||
                tunnel.Url != $"http://127.0.0.1:{home.Port}")
                throw new InvalidOperationException("SSH 桥返回了无效的本机隧道地址。");
            RemoteInstanceId = tunnel.InstanceId;
            return home;
        }

        var output = process.StandardOutput.ReadToEndAsync(timeout);
        await Exited.WaitAsync(timeout);
        var json = await output.WaitAsync(timeout);
        if (process.ExitCode != 0) throw await ExitErrorAsync(timeout);
        ServiceResult? service;
        try { service = JsonSerializer.Deserialize<ServiceResult>(json, ServiceJson); }
        catch (JsonException error) { throw new InvalidOperationException("本机服务返回的连接信息格式无效。", error); }
        if (service is not { Status: "started" or "reused", Pid: > 0, Port: > 0 })
            throw new InvalidOperationException("本机服务返回的连接信息无效。");
        if (requestedPort != null && service.Port != requestedPort)
            throw new InvalidOperationException($"本机服务端口 {service.Port} 与 HITCH_PORT 指定的 {requestedPort} 不一致。");
        var local = new Uri($"http://127.0.0.1:{service.Port}/");
        using var http = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false, UseProxy = false })
            { Timeout = TimeSpan.FromSeconds(4) };
        var health = await http.GetFromJsonAsync<Health>(new Uri(local, "health"), timeout);
        if (health is not { Status: "ok", PendingApprovals: >= 0 } || health.Port != service.Port || health.Pid != service.Pid)
            throw new InvalidOperationException($"端口 {service.Port} 未返回匹配的 Hitch 服务信息。请检查 HITCH_PORT。");
        return local;
    }

    public async Task<Exception> ExitErrorAsync(CancellationToken token)
    {
        await Exited.WaitAsync(token);
        var reason = remote ? "SSH 连接已断开" : "本机服务启动失败";
        var detail = await errors.WaitAsync(TimeSpan.FromSeconds(3), token);
        return new InvalidOperationException($"{reason}（退出码 {process.ExitCode}）。\n{detail.Trim()}");
    }

    public async ValueTask DisposeAsync()
    {
        using (process)
        {
            if (process.HasExited) return;
            if (remote)
            {
                process.StandardInput.Close();
                if (await Task.WhenAny(Exited, Task.Delay(3000)) == Exited) return;
            }
            if (!process.HasExited) process.Kill(entireProcessTree: true);
            await Exited.WaitAsync(TimeSpan.FromSeconds(5));
        }
    }
}
