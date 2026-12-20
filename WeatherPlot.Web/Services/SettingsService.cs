using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.DataProtection;
using WeatherPlot.Models;

namespace WeatherPlot.Services;

/// <summary>
/// Loads/saves the connection panel's fields to <c>%AppData%\WeatherPlot\settings.json</c>, or to
/// <c>$XDG_CONFIG_HOME/WeatherPlot/settings.json</c> on Linux (which is <c>/data/WeatherPlot/</c> in
/// the Docker image). The password is never written in plain text: Windows encrypts it with DPAPI
/// (current-user scope); Linux with a key file kept beside the settings file.
/// </summary>
public static class SettingsService
{
    // Binds the encrypted blob to this app + purpose, so a blob from another app or purpose won't decrypt here.
    private static readonly byte[] Entropy = Encoding.UTF8.GetBytes("WeatherPlot.password.v1");

    private static readonly string SettingsDirectory =
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "WeatherPlot");

    private static readonly string SettingsPath = Path.Combine(SettingsDirectory, "settings.json");

    private static readonly Lazy<IDataProtector> KeyFileProtector = new(() =>
        DataProtectionProvider.Create(new DirectoryInfo(Path.Combine(SettingsDirectory, "keys")))
            .CreateProtector("WeatherPlot.password.v1"));

    private static readonly JsonSerializerOptions JsonOptions = new() { WriteIndented = true };

    public static (AppSettings Settings, string Password) Load()
    {
        try
        {
            if (!File.Exists(SettingsPath)) return (new AppSettings(), "");
            var json = File.ReadAllText(SettingsPath);
            var settings = JsonSerializer.Deserialize<AppSettings>(json, JsonOptions) ?? new AppSettings();
            return (settings, DecryptPassword(settings.ProtectedPassword));
        }
        catch
        {
            // Missing/corrupt settings file — start from defaults rather than fail app startup.
            return (new AppSettings(), "");
        }
    }

    public static void Save(AppSettings settings, string password)
    {
        try
        {
            settings.ProtectedPassword = EncryptPassword(password);
            Directory.CreateDirectory(SettingsDirectory);
            var json = JsonSerializer.Serialize(settings, JsonOptions);
            // Write-then-replace so a crash mid-write never leaves a truncated file behind.
            var tmpPath = SettingsPath + ".tmp";
            File.WriteAllText(tmpPath, json);
            File.Move(tmpPath, SettingsPath, overwrite: true);
        }
        catch
        {
            // Best-effort persistence — a save failure must never crash the app.
        }
    }

    private static string EncryptPassword(string password)
    {
        if (string.IsNullOrEmpty(password)) return "";
        var bytes = Encoding.UTF8.GetBytes(password);
        var protectedBytes = OperatingSystem.IsWindows()
            ? ProtectedData.Protect(bytes, Entropy, DataProtectionScope.CurrentUser)
            : KeyFileProtector.Value.Protect(bytes);
        return Convert.ToBase64String(protectedBytes);
    }

    private static string DecryptPassword(string protectedPassword)
    {
        if (string.IsNullOrEmpty(protectedPassword)) return "";
        try
        {
            var protectedBytes = Convert.FromBase64String(protectedPassword);
            var bytes = OperatingSystem.IsWindows()
                ? ProtectedData.Unprotect(protectedBytes, Entropy, DataProtectionScope.CurrentUser)
                : KeyFileProtector.Value.Unprotect(protectedBytes);
            return Encoding.UTF8.GetString(bytes);
        }
        catch (CryptographicException)
        {
            // Encrypted by a different user/machine (or the file was hand-edited) — treat as no saved password.
            return "";
        }
        catch (FormatException)
        {
            return "";
        }
    }
}
