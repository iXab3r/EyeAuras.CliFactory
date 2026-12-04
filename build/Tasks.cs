using System.Text.Json;
using System.Text.Json.Nodes;
using Cake.Core;
using Cake.Frosting;

[TaskName("Verify")]
public sealed class VerifyTask : AsyncFrostingTask<BuildContext>
{
    public override async Task RunAsync(BuildContext context)
    {
        await context.Run("dotnet", "run", "--file", "scripts/bootstrap.cs");
        Console.WriteLine(await context.Run("npm", ["run", "browser:install", "--", .. (OperatingSystem.IsLinux() && Environment.GetEnvironmentVariable("CI") == "true" ? new[] { "--with-deps" } : Array.Empty<string>())]));
        Console.WriteLine(OperatingSystem.IsLinux() && string.IsNullOrEmpty(Environment.GetEnvironmentVariable("DISPLAY"))
            ? await context.Run("xvfb-run", "--auto-servernum", "npm", "test")
            : await context.Run("npm", "test"));
        Console.WriteLine(await context.Run("npm", "run", "test:packages"));
        Console.WriteLine(await context.Run("node", "--test", "scripts/test-release.mjs"));
    }
}

[TaskName("SetVersion")]
public sealed class SetVersionTask : AsyncFrostingTask<BuildContext>
{
    public override async Task RunAsync(BuildContext context)
    {
        var version = context.RequireVersion();
        var files = new[] { "packages", "integrations" }.SelectMany(folder => Directory.GetDirectories(Path.Combine(context.Root, folder)))
            .Select(directory => Path.Combine(directory, "package.json")).Where(File.Exists);
        foreach (var path in files)
        {
            var json = JsonNode.Parse(File.ReadAllText(path))!;
            var released = BuildContext.Packages.Select(package => package.Name).ToHashSet();
            if (released.Contains(json["name"]!.GetValue<string>())) json["version"] = version;
            // Exact pins keep IPC on the Core released beside it, and the examples on both.
            foreach (var kind in BuildContext.DependencyKinds)
                if (json[kind] is JsonObject dependencies)
                    foreach (var name in released.Where(dependencies.ContainsKey)) dependencies[name] = version;
            // Package files are not HTML: write "&&" and "+" literally, not as JSON Unicode escapes.
            File.WriteAllText(path, json.ToJsonString(new JsonSerializerOptions { WriteIndented = true,
                Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping }) + "\n");
        }
        await context.Run("npm", "install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund");
        context.CheckVersions();
    }
}

[TaskName("CheckRelease")]
public sealed class CheckReleaseTask : AsyncFrostingTask<BuildContext>
{
    public override async Task RunAsync(BuildContext context)
    {
        context.CheckVersions();
        var revision = Environment.GetEnvironmentVariable("RELEASE_REVISION") ?? "";
        if (!System.Text.RegularExpressions.Regex.IsMatch(revision, "^[0-9a-f]{40}$") || revision != await context.Run("git", "rev-parse", "HEAD"))
            throw new CakeException("RELEASE_REVISION must equal the full checkout SHA.");
        if (context.DryRun) return;
        if ((await context.Run("git", "status", "--porcelain")).Length > 0) throw new CakeException("A live release requires a clean working tree.");
    }
}

[TaskName("Pack")]
[IsDependentOn(typeof(CheckReleaseTask))]
[IsDependentOn(typeof(VerifyTask))]
public sealed class PackTask : AsyncFrostingTask<BuildContext>
{
    public override async Task RunAsync(BuildContext context)
    {
        Directory.CreateDirectory(context.ReleaseDirectory);
        var version = context.RequireVersion();
        using var packed = JsonDocument.Parse(await context.Run("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", context.ReleaseDirectory,
            .. BuildContext.Packages.SelectMany(package => new[] { "--workspace", package.Name })]));
        var archives = BuildContext.Packages.Select(release =>
        {
            var package = packed.RootElement.EnumerateArray().Single(item => item.GetProperty("name").GetString() == release.Name);
            if (package.GetProperty("version").GetString() != version) throw new CakeException("Packed version differs from release version.");
            return new ReleaseArchive(release.Name, package.GetProperty("filename").GetString()!,
                package.GetProperty("shasum").GetString()!, package.GetProperty("integrity").GetString()!);
        }).ToArray();
        var manifest = new ReleaseManifest(version, await context.Run("git", "rev-parse", "HEAD"), archives);
        File.WriteAllText(Path.Combine(context.ReleaseDirectory, "release-manifest.json"),
            JsonSerializer.Serialize(manifest, new JsonSerializerOptions { WriteIndented = true }) + "\n");
        // The installed-package check installs both exact archives together.
        Console.WriteLine(await context.Run("npm", "run", "test:packages", "--", "--tarball", Path.Combine(context.ReleaseDirectory, archives[0].file),
            "--ipc-tarball", Path.Combine(context.ReleaseDirectory, archives[1].file)));
    }
}
