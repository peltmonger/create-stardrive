import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const repoRoot = path.resolve(import.meta.dirname, "..");
// Pin a released boilerplate for reproducible compatibility checks.
// Refresh this baseline when a Stardrive release changes generated-project behavior.
const boilerplateVersion = "1.7.7";
const legacy = process.argv.includes("--wrangler");
const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "create-stardrive-smoke-"));
const fixtureName = "stardrive-smoke";
const fixtureDir = path.join(fixtureRoot, fixtureName);

function run(command, args, options = {}) {
  execFileSync(command, args, { stdio: "inherit", ...options });
}

function assertMissing(relativePath) {
  assert.equal(fs.existsSync(path.join(fixtureDir, relativePath)), false, `${relativePath} should be removed`);
}

function readPackageJson(dir = fixtureDir) {
  const content = fs.readFileSync(path.join(dir, "package.json"), "utf8");
  assert.equal(content.endsWith("\n"), true, "package.json should end with a newline");
  return JSON.parse(content);
}

function assertDefaultProject() {
  assert.equal(fs.readFileSync(path.join(fixtureDir, "STARDRIVE_AGENT_MODE.md"), "utf8"), "project\n");

  const pkg = readPackageJson();
  assert.equal(pkg.name, fixtureName);
  if (process.env.STARDRIVE_TEMPLATE_DIR) {
    const candidate = JSON.parse(fs.readFileSync(path.join(process.env.STARDRIVE_TEMPLATE_DIR, "package.json"), "utf8"));
    assert.equal(pkg.stardriveVersion, candidate.stardriveVersion, "smoke must use the candidate template, not the released baseline");
    assert.equal(pkg.engines.node, candidate.engines.node, "generated sites must preserve the candidate Node policy");
  }
  assert.equal(pkg.scripts["sync-version"], undefined);
  assert.equal(pkg.scripts.prebuild, undefined);
  assert.equal(pkg.scripts["check:artifacts"], undefined, "boilerplate-only artifact checks should not ship to generated sites");

  for (const entry of [
    ".github",
    "SECURITY.md",
    "CHANGELOG.md",
    "repository-header.png",
    "scripts/syncVersion.js",
    "scripts/verifyBuildArtifacts.js",
    "public/.well-known/agent-skills",
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "bun.lockb",
  ]) {
    assertMissing(entry);
  }

  for (const entry of [
    "src/pages/blog",
    "src/pages/faq.astro",
    "src/pages/integration",
    "src/pages/events",
    legacy ? "wrangler.jsonc" : "cloudflare.config.ts",
  ]) {
    assert.equal(fs.existsSync(path.join(fixtureDir, entry)), true, `${entry} should be retained by default`);
  }
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  assert.ok(deps["@astrojs/cloudflare"]);
  assert.ok(deps[legacy ? "wrangler" : "cf"]);
  if (!legacy) {
    assert.ok(deps["@cloudflare/build-output-utils"]);
    assert.equal(pkg.scripts.deploy, "cf deploy --prebuilt");
  }
}

async function applyTrimmedFeatures(dir, features) {
  const runnerPath = path.join(fixtureRoot, "apply-trimmed-features.mjs");
  await build({
    bundle: true,
    format: "esm",
    outfile: runnerPath,
    platform: "node",
    stdin: {
      contents: `import { applyFeatureRemovals } from ${JSON.stringify(path.join(repoRoot, "src/features.ts"))}; applyFeatureRemovals(process.argv[2], process.argv.slice(3));`,
      loader: "ts",
      resolveDir: repoRoot,
    },
  });
  run("node", [runnerPath, dir, ...features]);
}

function assertStatic(dir) {
  const pkg = readPackageJson(dir);
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const files = [
    "cloudflare.config.ts", "wrangler.jsonc", "worker-configuration.d.ts",
    "scripts/fixWranglerConfig.js", "scripts/purgeCloudflareCache.js", "public/_headers", "public/_redirects",
  ];
  assert.deepEqual([
    ...files.filter(file => fs.existsSync(path.join(dir, file))),
    ...["cf", "wrangler", "@astrojs/cloudflare", "@cloudflare/build-output-utils"].filter(name => name in deps),
    ...["deploy", "generate-types", "purge:cloudflare"].filter(name => name in pkg.scripts),
  ], [], "Cloudflare leftovers");
  assert.equal(pkg.scripts["check:type"], "tsc --noEmit");
  const read = file => fs.readFileSync(path.join(dir, file), "utf8");
  assert.doesNotMatch(read("astro.config.ts"), /@astrojs\/cloudflare|adapter:\s*cloudflare/);
  assert.doesNotMatch(read("tsconfig.json"), /\.cloudflare\/|worker-configuration/);
  assert.doesNotMatch(read("scripts/postbuild.js"), /fixWranglerConfig/);
  if (!legacy) assert.doesNotMatch(read("scripts/buildAssets.js"), /@cloudflare|cloudflare\.config|getWorkerAssetsDir/);
}

function assertTrimmedProject() {
  for (const entry of [
    "src/pages/blog",
    "src/pages/faq.astro",
    "src/pages/integration",
    "src/pages/events",
  ]) {
    assertMissing(entry);
  }

  assertStatic(fixtureDir);

  const footerNav = fs.readFileSync(path.join(fixtureDir, "src/components/layout/nav/footer-nav.astro"), "utf8");
  assert.equal(
    (footerNav.match(/<a\b/g) ?? []).length,
    (footerNav.match(/<\/a>/g) ?? []).length,
    "trimmed footer navigation should not leave orphaned anchors",
  );

  const themeConfig = fs.readFileSync(path.join(fixtureDir, "theme.config.ts"), "utf8");
  assert.match(themeConfig, /droppedFeatures: \['blog', 'faq', 'integrations', 'events', 'cloudflare'\]/);
}

run("node", ["build.mjs"], { cwd: repoRoot });
if (process.env.STARDRIVE_TEMPLATE_DIR) {
  // Test-only candidate source: keep release resolution and the shipped CLI unchanged.
  const candidateDir = path.resolve(process.env.STARDRIVE_TEMPLATE_DIR);
  fs.cpSync(candidateDir, fixtureDir, {
    recursive: true,
    filter: (source) => ![".git", "node_modules", "dist", ".astro", ".wrangler"].includes(path.basename(source)),
  });
  const runnerPath = path.join(fixtureRoot, "prepare-candidate.mjs");
  await build({
    bundle: true,
    format: "esm",
    outfile: runnerPath,
    platform: "node",
    stdin: {
      contents: `import { trimProject, calibratePackageJson, calibrateGitignore, setAgentMode } from ${JSON.stringify(path.join(repoRoot, "src/scaffold.ts"))};
        const target = process.argv[2];
        trimProject(target);
        calibratePackageJson(target, ${JSON.stringify(fixtureName)}, "npm");
        calibrateGitignore(target, "npm");
        setAgentMode(target);`,
      loader: "ts",
      resolveDir: repoRoot,
    },
  });
  run("node", [runnerPath, fixtureDir]);
} else {
  run("node", [path.join(repoRoot, "bin/index.js"), fixtureName, "--version", boilerplateVersion, "--no-install"], { cwd: fixtureRoot });
}
assertDefaultProject();
const staticDir = path.join(fixtureRoot, "static-only");
fs.cpSync(fixtureDir, staticDir, { recursive: true });
await applyTrimmedFeatures(staticDir, ["cloudflare"]);
assertStatic(staticDir);
if (!legacy) {
  const { buildAssetsDir } = await import(pathToFileURL(path.join(staticDir, "scripts/buildAssets.js")));
  assert.equal(buildAssetsDir, path.join(staticDir, "dist"));
}
assert.ok(fs.existsSync(path.join(staticDir, "src/pages/blog")));
assert.equal(readPackageJson(staticDir).scripts.postbuild, readPackageJson().scripts.postbuild);
if (!process.argv.includes("--skip-install")) {
  // Keep adapter output and generated types out of the trimmed build.
  const cwd = path.join(fixtureRoot, "default-project");
  fs.cpSync(fixtureDir, cwd, { recursive: true });
  run("npm", ["install"], { cwd });
  run("npm", ["run", "check"], { cwd });
  run("npm", ["run", "build"], { cwd });
}
await applyTrimmedFeatures(fixtureDir, ["blog", "faq", "integrations", "events", "cloudflare"]);
assertTrimmedProject();

if (!process.argv.includes("--skip-install")) {
  run("npm", ["install"], { cwd: fixtureDir });
  run("npm", ["run", "check"], { cwd: fixtureDir });
  run("npm", ["run", "build"], { cwd: fixtureDir });
}

console.log(`Generated-project smoke passed at ${fixtureDir}`);
