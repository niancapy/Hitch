using System.Globalization;
using System.Net;
using System.Net.Sockets;
using System.Text.RegularExpressions;

namespace Hitch;

internal sealed record SshTarget(string Host, ushort? SshPort, ushort RemotePort, string Identity)
{
    public static string DefaultRemotePort => Environment.GetEnvironmentVariable("HITCH_MODE") == "prod" ? "7420" : "7421";

    public static ushort Port(string value, string name)
    {
        if (ushort.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out var port) && port > 0)
            return port;
        throw new ArgumentException($"{name} 必须在 1 到 65535 之间。");
    }

    public static SshTarget Create(string host, string sshPort, string remotePort, string identity)
    {
        const string name = @"[a-zA-Z0-9_][a-zA-Z0-9_.-]*";
        var match = Regex.Match(host, $@"\A(?:{name}@)?(?:{name}|([a-fA-F0-9:.]+|\[[a-fA-F0-9:]+\]))\z");
        var ipv6 = match.Groups[1];
        if (!match.Success || ipv6.Success && (!IPAddress.TryParse(ipv6.Value.Trim('[', ']'), out var address) ||
            address.AddressFamily != AddressFamily.InterNetworkV6))
            throw new ArgumentException("请输入 SSH 目标，例如 user@host 或 SSH 配置中的别名。");
        return new(host, sshPort == "" ? null : Port(sshPort, "SSH 端口"), Port(remotePort, "远端服务端口"),
            identity == "" ? "" : Path.GetFullPath(identity));
    }

    public static SshTarget? Parse(string[] args)
    {
        if (args.Length == 0) return null;
        var values = new Dictionary<string, string>();
        for (var i = 0; i < args.Length; i += 2)
        {
            var name = args[i];
            if (name is not ("--ssh" or "--ssh-port" or "--remote-port" or "--identity") ||
                i + 1 == args.Length || string.IsNullOrWhiteSpace(args[i + 1]) ||
                args[i + 1].StartsWith("--", StringComparison.Ordinal) || !values.TryAdd(name, args[i + 1]))
                throw new ArgumentException("启动参数应为 --ssh TARGET [--ssh-port N] [--remote-port N] [--identity PATH]。");
        }
        return Create(values.GetValueOrDefault("--ssh", ""), values.GetValueOrDefault("--ssh-port", ""),
            values.GetValueOrDefault("--remote-port", DefaultRemotePort), values.GetValueOrDefault("--identity", ""));
    }
}

internal sealed class SshDialog : Form
{
    public SshTarget? Target { get; private set; }

    public SshDialog(SshTarget? previous, DesktopTheme theme)
    {
        Text = "连接 SSH 工作台";
        HandleCreated += (_, _) => theme.ApplyTitleBar(Handle);
        BackColor = theme.Card;
        ForeColor = theme.Text;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        StartPosition = FormStartPosition.CenterParent;
        MinimizeBox = MaximizeBox = ShowInTaskbar = false;
        AutoSize = true;
        AutoSizeMode = AutoSizeMode.GrowAndShrink;
        Padding = new Padding(16);
        var fields = new TableLayoutPanel { ColumnCount = 3, AutoSize = true, Dock = DockStyle.Fill };
        fields.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        fields.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 280));
        fields.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        Controls.Add(fields);

        TextBox Field(int row, string label, string? value, string hint = "")
        {
            fields.Controls.Add(new Label {
                Text = label, AutoSize = true, Anchor = AnchorStyles.Left, ForeColor = theme.Muted
            }, 0, row);
            var input = new TextBox {
                Text = value ?? "", PlaceholderText = hint, AccessibleName = label, Dock = DockStyle.Fill,
                BorderStyle = BorderStyle.None, BackColor = theme.Card, ForeColor = theme.Text,
                Margin = new Padding(12, 12, 7, 12)
            };
            fields.Paint += (_, e) => ControlPaint.DrawBorder(e.Graphics, Rectangle.Inflate(input.Bounds, 4, 4),
                input.Focused ? theme.Accent : theme.Divider, ButtonBorderStyle.Solid);
            input.GotFocus += (_, _) => fields.Invalidate();
            input.LostFocus += (_, _) => fields.Invalidate();
            fields.Controls.Add(input, 1, row);
            if (row != 3) fields.SetColumnSpan(input, 2);
            return input;
        }

        var host = Field(0, "SSH 目标", previous?.Host, "user@host、主机名或 SSH 配置别名");
        var sshPort = Field(1, "SSH 端口", previous?.SshPort?.ToString(), "留空使用 SSH 配置");
        var remotePort = Field(2, "远端服务端口", previous?.RemotePort.ToString() ?? SshTarget.DefaultRemotePort);
        var key = Field(3, "私钥路径", previous?.Identity, "可选");
        var browse = DesktopTheme.FlatButton("浏览…");
        theme.ApplyButton(browse);
        browse.Anchor = AnchorStyles.None;
        browse.Click += (_, _) =>
        {
            using var picker = new OpenFileDialog { Title = "选择 SSH 私钥" };
            if (picker.ShowDialog(this) == DialogResult.OK) key.Text = picker.FileName;
        };
        fields.Controls.Add(browse, 2, 3);
        var actions = new FlowLayoutPanel {
            AutoSize = true, Anchor = AnchorStyles.Right, Margin = new Padding(0, 12, 0, 0)
        };
        var connect = DesktopTheme.PrimaryButton("连接");
        theme.ApplyButton(connect, primary: true);
        connect.Click += (_, _) =>
        {
            try
            {
                Target = SshTarget.Create(host.Text.Trim(), sshPort.Text.Trim(), remotePort.Text.Trim(), key.Text.Trim());
                DialogResult = DialogResult.OK;
            }
            catch (ArgumentException error)
            {
                MessageBox.Show(this, error.Message, Text, MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        };
        var cancel = DesktopTheme.FlatButton("取消");
        theme.ApplyButton(cancel);
        cancel.DialogResult = DialogResult.Cancel;
        actions.Controls.AddRange([connect, cancel]);
        fields.Controls.Add(actions, 0, 4);
        fields.SetColumnSpan(actions, 3);
        AcceptButton = connect;
        CancelButton = cancel;
    }
}
