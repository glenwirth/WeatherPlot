# Multi-stage build: SDK image compiles, aspnet runtime image ships.
FROM mcr.microsoft.com/dotnet/sdk:8.0 AS build
WORKDIR /src
COPY WeatherPlot.Web/WeatherPlot.Web.csproj .
RUN dotnet restore
COPY WeatherPlot.Web/ .
RUN dotnet publish -c Release -o /app --no-restore

FROM mcr.microsoft.com/dotnet/aspnet:8.0
WORKDIR /app
COPY --from=build /app .

# Settings and the saved password live in /data, so mount a volume there to keep them across container rebuilds.
RUN mkdir /data && chown app:app /data
ENV XDG_CONFIG_HOME=/data
VOLUME /data

# localhost inside a container is the container itself; this is the computer running Docker.
ENV I3X_BASE_URL=http://host.docker.internal:8885

# The app listens on 5086; clear the base image's default of 8080 so .NET doesn't warn about it.
ENV ASPNETCORE_HTTP_PORTS=

USER app
EXPOSE 5086
ENTRYPOINT ["dotnet", "WeatherPlot.Web.dll"]
