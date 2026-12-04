using System.Security.Cryptography;
using System.Text.Json;
using Cake.Core;
using Cake.Frosting;

/// <summary>One tested archive of the release set.</summary>
public sealed record ReleaseArchive(string name, string file, string shasum, string integrity);

/// <summary>Evidence binding every tested archive to one version and source revision.</summary>
public sealed record ReleaseManifest(string version, string commit, ReleaseArchive[] packages);

/// <summary>Runs staged publication only; approval remains an owner action on npm.</summary>
public sealed class ReleaseFlow(BuildContext context) : IDisposable
{
    private const string Registry = "https://registry.npmjs.org/";
    private readonly string temporary = Path.Combine(Path.GetTempPath(), "factory-release-" + Guid.NewGuid());
    private readonly JsonSerializerOptions json = new() { WriteIndented = true };
    private readonly Dictionary<string, string> stageIds = new();
    private ReleaseManifest manifest = null!;
    private string Archive(ReleaseArchive archive) => Path.Combine(context.ReleaseDirectory, archive.file);

    public async Task Execute(string mode)
    {
        if (context.DryRun && mode != "dry-run") throw new CakeException("Use target DryRun with --dry-run.");
        await new CheckReleaseTask().RunAsync(context);
        manifest = JsonSerializer.Deserialize<ReleaseManifest>(File.ReadAllText(Path.Combine(context.ReleaseDirectory, "release-manifest.json")))!;
        if (manifest.packages is null || manifest.version != context.RequireVersion() || manifest.commit != Environment.GetEnvironmentVariable("RELEASE_REVISION")
            || !manifest.packages.Select(archive => archive.name).SequenceEqual(BuildContext.Packages.Select(package => package.Name))
            || manifest.packages.Any(archive => Path.GetFileName(archive.file) != archive.file || Integrity(Archive(archive)) != archive.integrity))
            throw new CakeException("Release archives do not match the source manifest.");
        if (OperatingSystem.IsWindows()) Directory.CreateDirectory(temporary);
        else Directory.CreateDirectory(temporary, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        File.WriteAllText(Path.Combine(temporary, "npmrc"), "");
        File.WriteAllText(Path.Combine(temporary, "global-npmrc"), "");
        if (mode == "dry-run")
        {
            foreach (var archive in manifest.packages)
                await Npm(context.Root, ["publish", Archive(archive), "--dry-run", "--access", "public", "--tag", "latest"]);
            Receipt("dry-run-verified");
        }
        else if (mode == "stage") await Stage();
        else if (mode == "verify-registry") await VerifyRegistry();
        else throw new CakeException("Unknown release mode.");
    }

    private async Task Stage()
    {
        var remote = await context.Run("git", "ls-remote", "origin", "refs/heads/main");
        if (remote.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries).FirstOrDefault() != manifest.commit)
            throw new CakeException("Staging requires the current remote main tip.");
        var token = Environment.GetEnvironmentVariable("NPM_TOKEN");
        if (string.IsNullOrWhiteSpace(token)) throw new CakeException("Staging requires NPM_TOKEN.");
        File.WriteAllText(Path.Combine(temporary, "npmrc"), "//registry.npmjs.org/:_authToken=${NPM_TOKEN}\n");
        if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(Path.Combine(temporary, "npmrc"), UnixFileMode.UserRead | UnixFileMode.UserWrite);
        // Check every package before staging any, so an existing stage never leaves a partial set.
        foreach (var archive in manifest.packages)
        {
            // Staging a package that does not exist yet creates it (with a 0.0.0-stage placeholder),
            // so a package absent from the registry cannot already have a stage to inspect.
            if (!await Published(archive.name)) continue;
            using var stages = JsonDocument.Parse(await Npm(context.Root, ["stage", "list", archive.name, "--json"], token));
            if (stages.RootElement.EnumerateArray().Any(item => item.GetProperty("version").GetString() == manifest.version))
                throw new CakeException($"{archive.name}@{manifest.version} already has a stage; inspect its receipt before retrying.");
        }
        // Core first: IPC pins this exact Core version.
        foreach (var archive in manifest.packages)
        {
            using var staged = JsonDocument.Parse(await Npm(context.Root, ["stage", "publish", Archive(archive), "--json", "--access", "public", "--tag", "latest"], token));
            var package = staged.RootElement.GetProperty(archive.name);
            var id = package.GetProperty("stageId").GetString()!;
            stageIds[archive.name] = id;
            // Keep the remote identity before checking metadata or downloading bytes.
            Receipt("staged-unverified");
            if (!Guid.TryParse(id, out _) || package.GetProperty("name").GetString() != archive.name
                || package.GetProperty("version").GetString() != manifest.version || package.GetProperty("integrity").GetString() != archive.integrity)
                throw new CakeException($"Stage metadata of {archive.name} differs from the tested archive; inspect the saved stage ID.");
            var download = Path.Combine(temporary, "download-" + stageIds.Count);
            Directory.CreateDirectory(download);
            await Npm(download, ["stage", "download", id], token);
            var archives = Directory.GetFiles(download, "*.tgz");
            if (archives.Length != 1 || Integrity(archives[0]) != archive.integrity)
                throw new CakeException($"Downloaded stage of {archive.name} differs from the tested archive; inspect the saved stage ID.");
        }
        Receipt("awaiting-2fa-approval");
        foreach (var archive in manifest.packages)
            Console.WriteLine($"Stage {stageIds[archive.name]} verified: {archive.name}@{manifest.version}.");
        Console.WriteLine("Owner approval of every listed stage is required on npm; approve Core before IPC.");
    }

    /// <summary>Whether the public registry knows the package at all; unauthenticated.</summary>
    private async Task<bool> Published(string name)
    {
        var status = await context.Run("curl", "--disable", "--silent", "--show-error", "--output", Path.Combine(temporary, "registry-package.json"),
            "--write-out", "%{http_code}", Registry + name.Replace("/", "%2f"));
        return status switch { "200" => true, "404" => false, _ => throw new CakeException($"Registry lookup of {name} failed.") };
    }

    private async Task VerifyRegistry()
    {
        if (manifest.version == "0.0.0-stage") throw new CakeException("The stage placeholder is not a release.");
        foreach (var archive in manifest.packages)
        {
            using var version = JsonDocument.Parse(await Npm(context.Root, ["view", $"{archive.name}@{manifest.version}", "version", "dist.integrity", "--json"]));
            using var latest = JsonDocument.Parse(await Npm(context.Root, ["view", archive.name, "dist-tags.latest", "--json"]));
            if (version.RootElement.GetProperty("version").GetString() != manifest.version
                || version.RootElement.GetProperty("dist.integrity").GetString() != archive.integrity || latest.RootElement.GetString() != manifest.version)
                throw new CakeException($"Registry version, latest tag or integrity of {archive.name} differs from the manifest.");
        }
        await Npm(context.Root, ["run", "test:registry", "--", manifest.version]);
        var token = Environment.GetEnvironmentVariable("GITHUB_TOKEN");
        if (string.IsNullOrWhiteSpace(token)) throw new CakeException("GitHub Release creation requires GITHUB_TOKEN.");
        // Use the GitHub API through curl: the CI Node image does not include gh.
        var headers = Path.Combine(temporary, "github-headers");
        File.WriteAllText(headers, $"Authorization: Bearer {token}\nAccept: application/vnd.github+json\nX-GitHub-Api-Version: 2022-11-28\n");
        if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(headers, UnixFileMode.UserRead | UnixFileMode.UserWrite);
        await CreateGitHubRelease(headers);
        Receipt("published-verified");
    }

    private async Task CreateGitHubRelease(string headers)
    {
        const string repository = "https://api.github.com/repos/iXab3r/EyeAuras.CliFactory";
        var tag = "v" + manifest.version;
        var tagRef = await context.Run("git", "ls-remote", "origin", "refs/tags/" + tag, "refs/tags/" + tag + "^{}");
        if (tagRef.Length > 0 && !tagRef.Split('\n').Last().StartsWith(manifest.commit + "\t", StringComparison.Ordinal))
            throw new CakeException("The release tag points to a different commit.");
        var response = Path.Combine(temporary, "github-response.json");
        async Task<string> Curl(params string[] arguments) => await context.Run("curl", ["--disable", "--silent", "--show-error", "--header", "@" + headers, "--output", response, "--write-out", "%{http_code}", .. arguments]);
        var status = await Curl(repository + "/releases/tags/" + tag);
        if (status == "404")
        {
            var body = Path.Combine(temporary, "github-release.json");
            File.WriteAllText(body, JsonSerializer.Serialize(new { tag_name = tag, target_commitish = manifest.commit, name = tag, body = string.Join("\n", manifest.packages.Select(archive => $"{archive.name}@{manifest.version}\nIntegrity: {archive.integrity}")) }));
            status = await Curl("--request", "POST", "--header", "Content-Type: application/json", "--data-binary", "@" + body, repository + "/releases");
            if (status != "201") throw new CakeException("GitHub Release creation failed; inspect the release before retrying.");
        }
        else if (status != "200") throw new CakeException("GitHub Release lookup failed.");
        else if (tagRef.Length == 0) throw new CakeException("The existing GitHub Release has no matching source tag.");
        using var release = JsonDocument.Parse(File.ReadAllText(response));
        var id = release.RootElement.GetProperty("id").GetInt64();
        var assets = release.RootElement.GetProperty("assets").EnumerateArray().ToDictionary(asset => asset.GetProperty("name").GetString()!);
        foreach (var file in manifest.packages.Select(Archive).Append(Path.Combine(context.ReleaseDirectory, "release-manifest.json")))
        {
            if (assets.TryGetValue(Path.GetFileName(file), out var existing))
            {
                var downloaded = Path.Combine(temporary, "existing-asset");
                await context.Run("curl", "--disable", "--fail", "--silent", "--show-error", "--location", "--output", downloaded, existing.GetProperty("browser_download_url").GetString()!);
                if (Integrity(downloaded) != Integrity(file)) throw new CakeException("Existing GitHub Release asset differs from the verified archive.");
                continue;
            }
            status = await Curl("--request", "POST", "--header", "Content-Type: application/octet-stream", "--data-binary", "@" + file,
                $"https://uploads.github.com/repos/iXab3r/EyeAuras.CliFactory/releases/{id}/assets?name={Uri.EscapeDataString(Path.GetFileName(file))}");
            if (status != "201") throw new CakeException("GitHub Release asset upload failed; inspect the release before retrying.");
        }
    }

    private Task<string> Npm(string directory, string[] arguments, string? token = null)
    {
        var environment = new Dictionary<string, string> {
            ["NPM_CONFIG_USERCONFIG"] = Path.Combine(temporary, "npmrc"), ["NPM_CONFIG_GLOBALCONFIG"] = Path.Combine(temporary, "global-npmrc"),
        };
        if (token is not null) environment["NPM_TOKEN"] = token;
        return context.RunAt(directory, "npm", ["--registry", Registry, .. arguments], environment);
    }

    /// <summary>Saved after every remote step: each staged package keeps its stage ID even on failure.</summary>
    private void Receipt(string status) => File.WriteAllText(Path.Combine(context.ReleaseDirectory, "release.json"),
        JsonSerializer.Serialize(new { status, revision = manifest.commit, manifest.version,
            packages = manifest.packages.Select(archive => new { archive.name, archive.integrity, stageId = stageIds.GetValueOrDefault(archive.name) }) }, json) + "\n");
    private static string Integrity(string path) => "sha512-" + Convert.ToBase64String(SHA512.HashData(File.ReadAllBytes(path)));
    public void Dispose() { if (Directory.Exists(temporary)) Directory.Delete(temporary, true); }
}

[TaskName("DryRun")]
[IsDependentOn(typeof(PackTask))]
public sealed class DryRunTask : AsyncFrostingTask<BuildContext>
{
    public override async Task RunAsync(BuildContext context) { using var flow = new ReleaseFlow(context); await flow.Execute("dry-run"); }
}

[TaskName("Stage")]
[IsDependentOn(typeof(PackTask))]
public sealed class StageTask : AsyncFrostingTask<BuildContext>
{
    public override async Task RunAsync(BuildContext context) { using var flow = new ReleaseFlow(context); await flow.Execute("stage"); }
}

/// <summary>Prepares an npm stage; only the owner can approve publication.</summary>
[TaskName("Release")]
[IsDependentOn(typeof(PackTask))]
public sealed class ReleaseTask : AsyncFrostingTask<BuildContext>
{
    public override async Task RunAsync(BuildContext context) { using var flow = new ReleaseFlow(context); await flow.Execute(context.DryRun ? "dry-run" : "stage"); }
}

[TaskName("VerifyRegistry")]
[IsDependentOn(typeof(PackTask))]
public sealed class VerifyRegistryTask : AsyncFrostingTask<BuildContext>
{
    public override async Task RunAsync(BuildContext context) { using var flow = new ReleaseFlow(context); await flow.Execute("verify-registry"); }
}
