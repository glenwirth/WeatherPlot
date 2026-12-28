using System.Text.Json;
using System.Text.Json.Serialization;

namespace WeatherPlot.Models;

// ----- GET /i3x/v1/info -----
public sealed class I3xInfoResponse
{
    [JsonPropertyName("serverName")] public string ServerName { get; set; } = "";
    [JsonPropertyName("specVersion")] public string SpecVersion { get; set; } = "";
    [JsonPropertyName("serverVersion")] public string ServerVersion { get; set; } = "";
}

// ----- GET /i3x/v1/objects -----
public sealed class ObjectsResponse
{
    [JsonPropertyName("success")] public bool Success { get; set; }
    [JsonPropertyName("result")] public List<I3xObjectInfo> Result { get; set; } = new();
}

public sealed class I3xObjectInfo
{
    [JsonPropertyName("elementId")] public string ElementId { get; set; } = "";
    [JsonPropertyName("displayName")] public string DisplayName { get; set; } = "";
    [JsonPropertyName("typeElementId")] public string? TypeElementId { get; set; }
    [JsonPropertyName("parentId")] public string? ParentId { get; set; }
    [JsonPropertyName("isComposition")] public bool IsComposition { get; set; }
    [JsonPropertyName("isExtended")] public bool IsExtended { get; set; }
}

// ----- POST /i3x/v1/objects/value (read) -----
public sealed class ReadValueRequest
{
    [JsonPropertyName("elementIds")] public List<string> ElementIds { get; set; } = new();
}

public sealed class ReadValueResponse
{
    [JsonPropertyName("success")] public bool Success { get; set; }
    [JsonPropertyName("results")] public List<ReadValueResult> Results { get; set; } = new();
}

public sealed class ReadValueResult
{
    [JsonPropertyName("success")] public bool Success { get; set; }
    [JsonPropertyName("elementId")] public string ElementId { get; set; } = "";
    [JsonPropertyName("result")] public ReadValueInner? Result { get; set; }
}

public sealed class ReadValueInner
{
    [JsonPropertyName("value")] public JsonElement Value { get; set; }
    [JsonPropertyName("quality")] public string? Quality { get; set; }
    [JsonPropertyName("timestamp")] public string? Timestamp { get; set; }
}

// ----- POST /i3x/v1/subscriptions/* (per the i3X 1.0 subscription API) -----
// The baseline capability is `sync` (polled). `stream` is optional and we do not use it:
// we open SSE to our own browser client and poll i3X sync every 10 s on behalf of it.

public sealed class CreateSubscriptionRequest
{
    [JsonPropertyName("clientId")] public string ClientId { get; set; } = "";
}

public sealed class CreateSubscriptionResponse
{
    [JsonPropertyName("subscriptionId")] public string SubscriptionId { get; set; } = "";
}

public sealed class RegisterSubscriptionRequest
{
    [JsonPropertyName("clientId")] public string ClientId { get; set; } = "";
    [JsonPropertyName("subscriptionId")] public string SubscriptionId { get; set; } = "";
    [JsonPropertyName("elementIds")] public List<string> ElementIds { get; set; } = new();
}

public sealed class SubscriptionSyncRequest
{
    [JsonPropertyName("clientId")] public string ClientId { get; set; } = "";
    [JsonPropertyName("subscriptionId")] public string SubscriptionId { get; set; } = "";
    [JsonPropertyName("lastSequenceNumber")] public long LastSequenceNumber { get; set; }
}

public sealed class SubscriptionSyncResponse
{
    [JsonPropertyName("updates")] public List<SubscriptionUpdate> Updates { get; set; } = new();
    [JsonPropertyName("latestSequenceNumber")] public long LatestSequenceNumber { get; set; }
}

public sealed class SubscriptionUpdate
{
    [JsonPropertyName("elementId")] public string ElementId { get; set; } = "";
    [JsonPropertyName("timestamp")] public string? Timestamp { get; set; }
}

public sealed class DeleteSubscriptionRequest
{
    [JsonPropertyName("clientId")] public string ClientId { get; set; } = "";
    [JsonPropertyName("subscriptionId")] public string SubscriptionId { get; set; } = "";
}

// ----- WeatherPlot forecast shape, flattened for the UI -----

/// <summary>One hour of forecast, as returned to the browser.</summary>
public sealed record ForecastPoint(
    [property: JsonPropertyName("time")] string Time,
    [property: JsonPropertyName("temperature")] double Temperature,
    [property: JsonPropertyName("windSpeed")] string WindSpeed,
    [property: JsonPropertyName("windDirection")] string WindDirection,
    [property: JsonPropertyName("forecast")] string Forecast);

/// <summary>One location's name + forecast series, as returned to the browser.</summary>
public sealed record LocationForecast(
    [property: JsonPropertyName("name")] string Name,
    [property: JsonPropertyName("points")] List<ForecastPoint> Points);
