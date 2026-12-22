using System.Diagnostics;
using System.Runtime.InteropServices;
using Microsoft.Win32;
using System.Text.Json;

namespace Hitch;

internal readonly record struct DesktopTheme(bool Dark)
{
    private static readonly Color Ivory = ColorTranslator.FromHtml("#FAF8F3");
    private static readonly Color Cobalt = ColorTranslator.FromHtml("#1E4FD6");
    public Color Surface => Dark ? ColorTranslator.FromHtml("#27292C") : Color.White;
    public Color Card => Dark ? ColorTranslator.FromHtml("#2B2D30") : Color.White;
    public Color Text => Dark ? Ivory : ColorTranslator.FromHtml("#2B2D30");
    public Color Bar => ColorTranslator.FromHtml(Dark ? "#1B1C1F" : "#F5F5F5");
    public Color Muted => ColorTranslator.FromHtml(Dark ? "#A6A8AD" : "#73757A");
    public Color Subtle => ColorTranslator.FromHtml(Dark ? "#7A7C80" : "#4A6491");
    public Color Divider => ColorTranslator.FromHtml(Dark ? "#3A3D42" : "#E5E5E5");
    public Color Accent => Dark ? ColorTranslator.FromHtml("#3B6EF5") : Cobalt;

    public static DesktopTheme FromWindows()
    {
        const string key = @"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize";
        try { return new(Registry.GetValue(key, "AppsUseLightTheme", null) is not 1); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or System.Security.SecurityException)
        {
            Trace.TraceWarning(error.Message);
            return new(true);
        }
    }

    public static DesktopTheme? FromMessage(string json)
    {
        try
        {
            var message = JsonElement.Parse(json);
            if (message.ValueKind != JsonValueKind.Object ||
                !message.TryGetProperty("type", out var type) || type.ValueKind != JsonValueKind.String ||
                !type.ValueEquals("hitch:theme") ||
                !message.TryGetProperty("theme", out var theme) || theme.ValueKind != JsonValueKind.String)
                return null;
            return theme.GetString() switch {
                "dark" => new(true),
                "light" => new(false),
                _ => null
            };
        }
        catch (JsonException error)
        {
            Trace.TraceWarning(error.Message);
            return null;
        }
    }

    public static Button FlatButton(string text) => new() {
        Text = text, AccessibleName = text, AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink,
        Padding = new Padding(8, 0, 8, 0), FlatStyle = FlatStyle.Flat, FlatAppearance = { BorderSize = 0 },
        UseVisualStyleBackColor = false
    };

    public static Button PrimaryButton(string text)
    {
        var button = FlatButton(text);
        void RestoreText() => button.ForeColor = button.BackColor == Cobalt ? Color.White : Ivory;
        button.BackColorChanged += (_, _) => RestoreText();
        // Inherit the surface text color while WinForms paints a neutral hover or press.
        button.MouseEnter += (_, _) => button.ForeColor = Color.Empty;
        button.MouseLeave += (_, _) => RestoreText();
        button.KeyDown += (_, e) => { if (e.KeyCode == Keys.Space) button.ForeColor = Color.Empty; };
        button.KeyUp += (_, e) =>
        {
            if (e.KeyCode == Keys.Space && !button.ClientRectangle.Contains(button.PointToClient(Control.MousePosition)))
                RestoreText();
        };
        return button;
    }

    public void ApplyButton(Button button, bool primary = false)
    {
        if (primary) button.BackColor = Accent;
        button.FlatAppearance.MouseOverBackColor = ColorTranslator.FromHtml(Dark ? "#32353A" : "#EBEBEB");
        button.FlatAppearance.MouseDownBackColor = ColorTranslator.FromHtml(Dark ? "#383C44" : "#E2E2E2");
    }

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr window, int attribute, ref int value, int size);

    public void ApplyTitleBar(IntPtr window)
    {
        const int DWMWA_USE_IMMERSIVE_DARK_MODE = 20;
        var enabled = Dark ? 1 : 0;
        // Windows versions without this attribute keep their standard title bar.
        _ = DwmSetWindowAttribute(window, DWMWA_USE_IMMERSIVE_DARK_MODE, ref enabled, sizeof(int));
        if (!OperatingSystem.IsWindowsVersionAtLeast(10, 0, 22000)) return;
        const int DWMWA_BORDER_COLOR = 34;
        const int DWMWA_CAPTION_COLOR = 35;
        const int DWMWA_TEXT_COLOR = 36;
        var border = ColorTranslator.ToWin32(Divider);
        var caption = ColorTranslator.ToWin32(Bar);
        var text = ColorTranslator.ToWin32(Text);
        _ = DwmSetWindowAttribute(window, DWMWA_BORDER_COLOR, ref border, sizeof(int));
        _ = DwmSetWindowAttribute(window, DWMWA_CAPTION_COLOR, ref caption, sizeof(int));
        _ = DwmSetWindowAttribute(window, DWMWA_TEXT_COLOR, ref text, sizeof(int));
    }
}
