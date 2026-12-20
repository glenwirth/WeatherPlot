using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json.Serialization;

namespace WeatherPlot.Services;

/// <summary>Intelligence Hub refused the login, so trying again with the same credentials won't help.</summary>
public sealed class LoginRejectedException(string message) : Exception(message);

/// <summary>
/// Logs in to HighByte Intelligence Hub (<c>POST /data/v1/login</c> under the Base URL) and shares
/// the returned access token between calls. The token lives in memory only.
/// </summary>
public static class HubLogin
{
    private const string LoginPath = "/data/v1/login";
    private static readonly TimeSpan ExpiryMargin = TimeSpan.FromSeconds(30);
    private static readonly HttpClient Http = new(new HttpClientHandler { AllowAutoRedirect = false }) { Timeout = TimeSpan.FromSeconds(15) };
    private static readonly SemaphoreSlim Gate = new(1, 1);

    private static (Uri Url, string Username, string Password) _tokenOwner;
    private static string? _token;
    private static DateTime _expiresUtc;

    /// <summary>
    /// Returns the current access token, logging in when there is none, it is about to expire, or it is
    /// <paramref name="rejectedToken"/> (one the server has just refused).
    /// </summary>
    public static async Task<string> GetTokenAsync(
        string baseUrl, string username, string password, string? rejectedToken, CancellationToken ct)
    {
        var owner = (new Uri(baseUrl + LoginPath), username, password);

        await Gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (_token != null && _token != rejectedToken && _tokenOwner == owner && DateTime.UtcNow < _expiresUtc)
                return _token;

            _token = null;
            var login = await LogInAsync(owner.Item1, username, password, ct).ConfigureAwait(false);
            _tokenOwner = owner;
            _expiresUtc = login.ExpiresIn > 0
                ? DateTime.UtcNow.AddSeconds(login.ExpiresIn) - ExpiryMargin
                : DateTime.MaxValue; // no lifetime given: use it until the server refuses it
            return _token = login.AccessToken!;
        }
        finally
        {
            Gate.Release();
        }
    }

    /// <summary>Drops the shared token, so the next call checks the username and password again.</summary>
    public static async Task ForgetTokenAsync(CancellationToken ct)
    {
        await Gate.WaitAsync(ct).ConfigureAwait(false);
        _token = null;
        Gate.Release();
    }

    private static async Task<LoginResponse> LogInAsync(Uri url, string username, string password, CancellationToken ct)
    {
        using var resp = await Http.PostAsJsonAsync(url, new { username, password }, ct).ConfigureAwait(false);
        switch (resp.StatusCode)
        {
            case HttpStatusCode.Unauthorized:
                throw new LoginRejectedException("Intelligence Hub didn't accept the username or password.");
            case HttpStatusCode.Forbidden:
                throw new LoginRejectedException(
                    "Username/password login is turned off in Intelligence Hub. Enable Allow Login Authentication in its HTTP Server settings.");
            case HttpStatusCode.NotFound:
                throw new LoginRejectedException($"No login found at {url}. Check the Base URL.");
            case >= HttpStatusCode.BadRequest and < HttpStatusCode.InternalServerError:
                throw new LoginRejectedException($"The login at {url} was refused: HTTP {(int)resp.StatusCode} {resp.ReasonPhrase}.");
        }
        resp.EnsureSuccessStatusCode();

        var login = await resp.Content.ReadFromJsonAsync<LoginResponse>(ct).ConfigureAwait(false);
        if (string.IsNullOrWhiteSpace(login?.AccessToken))
            throw new InvalidOperationException("Intelligence Hub's login reply had no access token.");
        return login;
    }

    private sealed class LoginResponse
    {
        [JsonPropertyName("access_token")] public string? AccessToken { get; set; }
        [JsonPropertyName("expires_in")] public long ExpiresIn { get; set; }
    }
}

/// <summary>
/// Adds the access token to each i3X request, and logs in again once if the server refuses it. A blank
/// password is still tried, since a user may have none. If that login is refused, requests go without
/// credentials, for servers that need no login.
/// </summary>
public sealed class HubLoginHandler(string baseUrl, string username, string password) : DelegatingHandler(new HttpClientHandler())
{
    private LoginRejectedException? _blankPasswordRefused;

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
    {
        string? token = null;
        if (_blankPasswordRefused == null)
        {
            try
            {
                token = await HubLogin.GetTokenAsync(baseUrl, username, password, null, ct).ConfigureAwait(false);
            }
            catch (LoginRejectedException ex) when (password.Length == 0)
            {
                _blankPasswordRefused = ex;
            }
        }

        if (token != null) request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        var response = await base.SendAsync(request, ct).ConfigureAwait(false);
        if (response.StatusCode != HttpStatusCode.Unauthorized) return response;

        response.Dispose();
        if (token == null) throw _blankPasswordRefused!;
        token = await HubLogin.GetTokenAsync(baseUrl, username, password, token, ct).ConfigureAwait(false);
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        return await base.SendAsync(request, ct).ConfigureAwait(false);
    }
}
