using System.Text.Json;
using WeatherPlot.Models;
using WeatherPlot.Services;

var builder = WebApplication.CreateBuilder(args);

// Test program: open to every computer on the network over plain HTTP, with no app-level login.
// Credentials in the connection panel are used server-to-HighByte; the browser user is never asked
// for them, following the same pattern as i3XLocationTracker.Web.
if (string.IsNullOrEmpty(builder.Configuration["urls"])) builder.WebHost.UseUrls("http://*:5086");

var app = builder.Build();
app.UseDefaultFiles();

// Browsers must check for a newer copy each time, or after an update they can mix an old script with a new page.
app.UseStaticFiles(new StaticFileOptions
{
    OnPrepareResponse = file => file.Context.Response.Headers.CacheControl = "no-cache",
});

// ----- Settings (the password is never sent back to the page) -----

app.MapGet("/api/settings", () => ToDto(SettingsService.Load()));

app.MapPut("/api/settings", (SettingsUpdate u) =>
{
    // This page always sends a password, even if blank. Without one, it's an old copy from the browser's cache.
    if (u.Password is null)
        return Results.BadRequest(new { error = "Your browser is showing an old copy of this page. Press Ctrl+F5 to reload it." });

    var (saved, savedPassword) = SettingsService.Load();
    var settings = new AppSettings
    {
        BaseUrl = u.BaseUrl,
        Username = u.Username,
    };
    // Never send a saved password to a different server: changing the address means entering it again.
    var keptPassword = SameServer(saved.BaseUrl, settings.BaseUrl) ? savedPassword : "";
    SettingsService.Save(settings, u.Password.Length == 0 ? keptPassword : u.Password);
    return Results.Ok(ToDto(SettingsService.Load()));
});

// ----- i3X calls, made server-side with the saved connection settings -----

app.MapPost("/api/connect", (CancellationToken ct) => CallI3x(async client =>
{
    // Log in afresh, so a changed username or password is always checked.
    await HubLogin.ForgetTokenAsync(ct);
    var info = await client.GetInfoAsync(ct);
    // /info can be served without a login on some servers, so prove the credentials work with a real call.
    if (string.IsNullOrEmpty(SettingsService.Load().Password)) await client.GetLocationNamesAsync(ct);
    return Results.Ok(new { info.ServerName, info.SpecVersion, info.ServerVersion });
}));

app.MapGet("/api/locations", (CancellationToken ct) => CallI3x(async client =>
    Results.Ok(await client.GetLocationNamesAsync(ct))));

app.MapGet("/api/forecast", (string? names, CancellationToken ct) => CallI3x(async client =>
{
    var requested = (names ?? "")
        .Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
        .ToList();
    if (requested.Count == 0) requested = await client.GetLocationNamesAsync(ct);
    var forecasts = await client.GetForecastsAsync(requested, ct);
    return Results.Ok(forecasts);
}));

// ----- i3X streaming: Server-Sent Events to the browser, backed by i3X subscription polling -----
// One SSE connection per browser tab. The server creates an i3X subscription on every Forecast
// elementId under the Weather root, polls /subscriptions/sync every 10 s, and pushes a fresh
// snapshot to the browser whenever any watched element changes. If the Hub doesn't implement
// i3X subscriptions, the loop silently falls back to a plain 60 s re-read (still useful).
//
// SSE event envelope:
//   event: update\n
//   data: <JSON array of LocationForecast>\n\n
// The browser's EventSource dispatches 'update' events and replaces its forecasts array wholesale.
app.MapGet("/api/forecast/stream", async (HttpContext http, CancellationToken ct) =>
{
    http.Response.Headers.ContentType = "text/event-stream";
    http.Response.Headers.CacheControl = "no-cache";
    http.Response.Headers["X-Accel-Buffering"] = "no";    // keep reverse-proxies from buffering us

    using var client = CreateClient();

    List<string> names;
    try
    {
        names = await client.GetLocationNamesAsync(ct);
    }
    catch (LoginRejectedException ex)
    {
        await WriteSseEvent(http, "error", JsonSerializer.Serialize(new { error = ex.Message, status = 401 }));
        return;
    }
    catch (Exception ex)
    {
        await WriteSseEvent(http, "error", JsonSerializer.Serialize(new { error = ex.Message, status = 502 }));
        return;
    }

    // Send the initial snapshot immediately so the chart has data the moment the stream opens.
    try
    {
        var initial = await client.GetForecastsAsync(names, ct);
        await WriteSseEvent(http, "update", JsonSerializer.Serialize(initial));
    }
    catch (OperationCanceledException) { return; }
    catch (Exception ex)
    {
        await WriteSseEvent(http, "error", JsonSerializer.Serialize(new { error = ex.Message, status = 502 }));
        return;
    }

    // Try to create an i3X subscription. On any failure other than cancellation we fall back
    // to a simpler re-read loop so the user still gets periodic refresh.
    var clientId = Guid.NewGuid().ToString();
    string? subscriptionId = null;
    var useSubscription = true;
    try
    {
        subscriptionId = await client.CreateSubscriptionAsync(clientId, ct);
        var elementIds = names.Select(n => $"Weather.{n}.Forecast").ToList();
        await client.RegisterSubscriptionAsync(clientId, subscriptionId, elementIds, ct);
    }
    catch (OperationCanceledException) { return; }
    catch (Exception)
    {
        useSubscription = false;      // Hub probably doesn't implement /subscriptions — degrade gracefully
    }

    try
    {
        long lastSeq = 0;
        while (!ct.IsCancellationRequested)
        {
            if (useSubscription)
            {
                try
                {
                    await Task.Delay(TimeSpan.FromSeconds(10), ct);
                    var sync = await client.SubscriptionSyncAsync(clientId, subscriptionId!, lastSeq, ct);
                    lastSeq = sync.LatestSequenceNumber;
                    if (sync.Updates.Count > 0)
                    {
                        var snap = await client.GetForecastsAsync(names, ct);
                        await WriteSseEvent(http, "update", JsonSerializer.Serialize(snap));
                    }
                }
                catch (OperationCanceledException) { break; }
                catch { useSubscription = false; }   // one-shot downgrade; keep serving the client
            }
            else
            {
                try
                {
                    await Task.Delay(TimeSpan.FromSeconds(60), ct);
                    var snap = await client.GetForecastsAsync(names, ct);
                    await WriteSseEvent(http, "update", JsonSerializer.Serialize(snap));
                }
                catch (OperationCanceledException) { break; }
                catch (Exception ex)
                {
                    await WriteSseEvent(http, "error", JsonSerializer.Serialize(new { error = ex.Message, status = 502 }));
                    // Keep the stream open — a transient Hub blip shouldn't kill the browser's EventSource.
                }
            }
        }
    }
    finally
    {
        if (subscriptionId is not null)
            await client.TryDeleteSubscriptionAsync(clientId, subscriptionId, CancellationToken.None);
    }
});

app.Run();

static async Task WriteSseEvent(HttpContext http, string eventName, string data)
{
    await http.Response.WriteAsync($"event: {eventName}\ndata: {data}\n\n", http.RequestAborted);
    await http.Response.Body.FlushAsync(http.RequestAborted);
}

static I3xClient CreateClient()
{
    var (settings, password) = SettingsService.Load();
    return new I3xClient(settings.BaseUrl, settings.Username, password);
}

static bool SameServer(string a, string b) =>
    Uri.TryCreate(a, UriKind.Absolute, out var x) && Uri.TryCreate(b, UriKind.Absolute, out var y)
    && Uri.Compare(x, y, UriComponents.SchemeAndServer, UriFormat.Unescaped, StringComparison.OrdinalIgnoreCase) == 0;

static async Task<IResult> CallI3x(Func<I3xClient, Task<IResult>> call)
{
    try
    {
        using var client = CreateClient();
        return await call(client);
    }
    catch (LoginRejectedException ex)
    {
        return Results.Json(new { error = ex.Message }, statusCode: StatusCodes.Status401Unauthorized);
    }
    catch (Exception ex) when (ex is not OperationCanceledException)
    {
        return Results.Json(new { error = ex.Message }, statusCode: StatusCodes.Status502BadGateway);
    }
}

static SettingsDto ToDto((AppSettings Settings, string Password) saved) => new(
    saved.Settings.BaseUrl, saved.Settings.Username, HasPassword: !string.IsNullOrEmpty(saved.Password));

record SettingsDto(string BaseUrl, string Username, bool HasPassword);
record SettingsUpdate(string BaseUrl, string Username, string? Password);
