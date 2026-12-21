using System.Diagnostics;
using System.Runtime.InteropServices;
using Microsoft.Win32;
using System.Text.Json;

namespace Hitch;

internal readonly record struct DesktopTheme(bool Dark)
{
    public Color Surface => Dark ? ColorTranslator.FromHtml("#15181e") : Color.White;
    public Color Text => ColorTranslator.FromHtml(Dark ? "#e3e6ec" : "#222732");
    public Color Bar => ColorTranslator.FromHtml(Dark ? "#0c0e12" : "#f1f2f5");
    public Color Muted => ColorTranslator.FromHtml(Dark ? "#9aa3b2" : "#525866");
    public Color Divider => ColorTranslator.FromHtml(Dark ? "#222732" : "#e3e6ec");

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

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr window, int attribute, ref int value, int size);

    public void ApplyTitleBar(IntPtr window)
    {
        const int DWMWA_USE_IMMERSIVE_DARK_MODE = 20;
        var enabled = Dark ? 1 : 0;
        // Windows versions without this attribute keep their standard title bar.
        _ = DwmSetWindowAttribute(window, DWMWA_USE_IMMERSIVE_DARK_MODE, ref enabled, sizeof(int));
    }
}
