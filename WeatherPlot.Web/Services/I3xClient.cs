using System.Net.Http.Json;
using System.Text.Json;
using WeatherPlot.Models;

namespace WeatherPlot.Services;

/// <summary>
/// Minimal client for the HighByte Intelligence Hub's i3X REST API that WeatherPlot needs:
/// GET /i3x/v1/objects (to discover locations under the Weather root) and POST /i3x/v1/objects/value
/// (to read each location's Forecast). The login/token handling lives in <see cref="HubLogin"/>.
/// </summary>
public sealed class I3xClient : IDisposable
{
    public const string ApiPath = "/i3x/v1";

    private const string WeatherRoot = "Weather";
    private const string ForecastChildName = "Forecast";

    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);

    private readonly string _apiUrl;
    private readonly HttpClient _http;

    public I3xClient(string baseUrl, string username, string password)
    {
        if (!Uri.TryCreate(baseUrl, UriKind.Absolute, out var uri)
            || (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps))
            throw new ArgumentException("The Base URL must be a full address, such as http://localhost:8885.");

        _apiUrl = baseUrl + ApiPath;
        _http = new HttpClient(new HubLoginHandler(baseUrl, username, password)) { Timeout = TimeSpan.FromSeconds(30) };
    }

    public async Task<I3xInfoResponse> GetInfoAsync(CancellationToken ct = default)
    {
        using var resp = await _http.GetAsync($"{_apiUrl}/info", ct).ConfigureAwait(false);
        resp.EnsureSuccessStatusCode();
        var info = await resp.Content.ReadFromJsonAsync<I3xInfoResponse>(JsonOptions, ct).ConfigureAwait(false);
        return info ?? new I3xInfoResponse();
    }

    /// <summary>
    /// Returns the display names of every direct child of the "Weather" root object, alphabetically.
    /// These are the locations the WeatherPlot UI offers in its multi-select dropdown.
    /// </summary>
    public async Task<List<string>> GetLocationNamesAsync(CancellationToken ct = default)
    {
        using var resp = await _http.GetAsync($"{_apiUrl}/objects", ct).ConfigureAwait(false);
        resp.EnsureSuccessStatusCode();
        var parsed = await resp.Content.ReadFromJsonAsync<ObjectsResponse>(JsonOptions, ct).ConfigureAwait(false);
        var all = parsed?.Result ?? new List<I3xObjectInfo>();
        return all
            .Where(o => string.Equals(o.ParentId, WeatherRoot, StringComparison.Ordinal))
            .Select(o => o.DisplayName)
            .Where(n => !string.IsNullOrWhiteSpace(n))
            .OrderBy(n => n, StringComparer.OrdinalIgnoreCase)
            .ToList();
    }

    /// <summary>
    /// Reads the <c>Forecast</c> object under each requested location and returns the flattened
    /// per-hour points. One POST /objects/value with every elementId at once.
    /// </summary>
    public async Task<List<LocationForecast>> GetForecastsAsync(IReadOnlyCollection<string> locationNames, CancellationToken ct = default)
    {
        if (locationNames.Count == 0) return new List<LocationForecast>();

        var elementIds = locationNames
            .Select(n => $"{WeatherRoot}.{n}.{ForecastChildName}")
            .ToList();
        var request = new ReadValueRequest { ElementIds = elementIds };

        using var resp = await _http.PostAsJsonAsync($"{_apiUrl}/objects/value", request, JsonOptions, ct).ConfigureAwait(false);
        resp.EnsureSuccessStatusCode();
        var parsed = await resp.Content.ReadFromJsonAsync<ReadValueResponse>(JsonOptions, ct).ConfigureAwait(false);
        var out_ = new List<LocationForecast>();
        if (parsed?.Results == null) return out_;

        // Map each result's elementId back to its location name, preserving the request order.
        var idToName = elementIds
            .Select((id, idx) => new { id, name = locationNames.ElementAt(idx) })
            .ToDictionary(x => x.id, x => x.name, StringComparer.Ordinal);

        foreach (var r in parsed.Results)
        {
            if (!r.Success || r.Result is null) continue;
            if (!idToName.TryGetValue(r.ElementId, out var displayName)) continue;
            out_.Add(new LocationForecast(displayName, ExtractPoints(r.Result.Value)));
        }
        // Preserve the alphabetical order the caller passed in (defensive against server reordering).
        out_.Sort((a, b) => string.Compare(a.Name, b.Name, StringComparison.OrdinalIgnoreCase));
        return out_;
    }

    private static List<ForecastPoint> ExtractPoints(JsonElement value)
    {
        var points = new List<ForecastPoint>();
        if (value.ValueKind != JsonValueKind.Object) return points;
        if (!value.TryGetProperty("Periods", out var periods) || periods.ValueKind != JsonValueKind.Array) return points;

        foreach (var p in periods.EnumerateArray())
        {
            if (p.ValueKind != JsonValueKind.Object) continue;
            points.Add(new ForecastPoint(
                Time: GetString(p, "Time"),
                Temperature: GetDouble(p, "Temperature"),
                WindSpeed: GetString(p, "WindSpeed"),
                WindDirection: GetString(p, "WindDirection"),
                Forecast: GetString(p, "Forecast")));
        }
        return points;
    }

    // ----- i3X subscriptions (baseline sync-polling flavour) -----
    // Any 4xx/5xx from these is signalled to the caller as an exception so the stream endpoint
    // can degrade to a simple periodic re-read. Cancellation is propagated verbatim.

    public async Task<string> CreateSubscriptionAsync(string clientId, CancellationToken ct = default)
    {
        var req = new CreateSubscriptionRequest { ClientId = clientId };
        using var resp = await _http.PostAsJsonAsync($"{_apiUrl}/subscriptions", req, JsonOptions, ct).ConfigureAwait(false);
        resp.EnsureSuccessStatusCode();
        var parsed = await resp.Content.ReadFromJsonAsync<CreateSubscriptionResponse>(JsonOptions, ct).ConfigureAwait(false);
        return parsed?.SubscriptionId ?? throw new InvalidOperationException("The Hub returned a subscription with no id.");
    }

    public async Task RegisterSubscriptionAsync(string clientId, string subscriptionId,
                                                IReadOnlyCollection<string> elementIds, CancellationToken ct = default)
    {
        var req = new RegisterSubscriptionRequest
        {
            ClientId = clientId,
            SubscriptionId = subscriptionId,
            ElementIds = elementIds.ToList(),
        };
        using var resp = await _http.PostAsJsonAsync($"{_apiUrl}/subscriptions/register", req, JsonOptions, ct).ConfigureAwait(false);
        resp.EnsureSuccessStatusCode();
    }

    public async Task<SubscriptionSyncResponse> SubscriptionSyncAsync(string clientId, string subscriptionId,
                                                                      long lastSequenceNumber, CancellationToken ct = default)
    {
        var req = new SubscriptionSyncRequest
        {
            ClientId = clientId,
            SubscriptionId = subscriptionId,
            LastSequenceNumber = lastSequenceNumber,
        };
        using var resp = await _http.PostAsJsonAsync($"{_apiUrl}/subscriptions/sync", req, JsonOptions, ct).ConfigureAwait(false);
        resp.EnsureSuccessStatusCode();
        return await resp.Content.ReadFromJsonAsync<SubscriptionSyncResponse>(JsonOptions, ct).ConfigureAwait(false)
               ?? new SubscriptionSyncResponse();
    }

    /// <summary>Best-effort delete — never throws, since the finally-block of the stream endpoint calls it.</summary>
    public async Task TryDeleteSubscriptionAsync(string clientId, string subscriptionId, CancellationToken ct = default)
    {
        try
        {
            var req = new DeleteSubscriptionRequest { ClientId = clientId, SubscriptionId = subscriptionId };
            using var resp = await _http.PostAsJsonAsync($"{_apiUrl}/subscriptions/delete", req, JsonOptions, ct).ConfigureAwait(false);
            // ignore status
        }
        catch { /* swallow — the Hub cleans these up on idle timeout anyway */ }
    }

    private static string GetString(JsonElement obj, string name) =>
        obj.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? (v.GetString() ?? "") : "";

    private static double GetDouble(JsonElement obj, string name)
    {
        if (!obj.TryGetProperty(name, out var v)) return 0;
        return v.ValueKind switch
        {
            JsonValueKind.Number => v.TryGetDouble(out var d) ? d : 0,
            JsonValueKind.String when double.TryParse(v.GetString(), System.Globalization.NumberStyles.Any,
                System.Globalization.CultureInfo.InvariantCulture, out var ds) => ds,
            _ => 0,
        };
    }

    public void Dispose() => _http.Dispose();
}
