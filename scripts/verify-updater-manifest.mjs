// Verifies the updater manifest a release actually published.
//
// Releases up to v0.3.0 shipped no latest.json at all, and nothing noticed:
// the app just never found an update. The bundler config is guarded by a Rust
// test, but only the published release can show whether the assets landed, so
// the release workflow runs this against the live URL the app polls.
//
// Usage: node scripts/verify-updater-manifest.mjs <manifest-url> [tag]

import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * Entries a release must publish, and the bundle each `url` must point at.
 *
 * An installed copy looks up `<os>-<arch>-<installer>` first and falls back to
 * `<os>-<arch>`, so every type in `bundle.targets` needs its own entry: without
 * one, a .deb install would download the AppImage and fail to install it. The
 * generic Windows entry is the NSIS setup.exe, which tauri-action only picks
 * when updaterJsonPreferNsis is set.
 */
const REQUIRED_SUFFIX = {
  "windows-x86_64": ".exe",
  "windows-x86_64-nsis": ".exe",
  "windows-x86_64-msi": ".msi",
  "linux-x86_64": ".AppImage",
  "linux-x86_64-appimage": ".AppImage",
  "linux-x86_64-deb": ".deb",
  "linux-x86_64-rpm": ".rpm",
};

export const REQUIRED_PLATFORMS = Object.keys(REQUIRED_SUFFIX);

/**
 * ID of the key behind a Tauri updater public key or signature, or null when
 * the value isn't one. Both are base64 of a minisign file, whose second line is
 * base64 of a 2-byte algorithm, the 8-byte key ID, then the key or signature.
 */
export function minisignKeyId(value) {
  const line = Buffer.from(value, "base64").toString("utf8").split(/\r?\n/)[1] ?? "";
  const bytes = Buffer.from(line, "base64");
  // The shortest valid payload is a public key: 2 + 8 + 32 bytes.
  if (bytes.length < 42) return null;
  // minisign prints the ID as a little-endian number.
  return Buffer.from(bytes.subarray(2, 10)).reverse().toString("hex").toUpperCase();
}

/** Why the manifest is for another version than expected, or null if it isn't. */
function versionProblem(manifest, expectedVersion) {
  const want = expectedVersion.replace(/^v/, "");
  const got = String(manifest?.version ?? "").replace(/^v/, "");
  return got === want ? null : `version is "${manifest?.version}", expected "${want}"`;
}

/**
 * Returns a list of human-readable problems; empty means the manifest is good.
 * `expectedVersion` is optional and may carry a leading "v".
 *
 * `pubkey` and `endpoint` are the updater settings compiled into the app. With
 * them, signatures must come from the matching private key (the build only logs
 * a warning when they don't, and every install would reject the update), and
 * downloads must belong to the same repository and to this version's release.
 */
export function validateManifest(manifest, expectedVersion, { pubkey, endpoint } = {}) {
  const problems = [];

  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) {
    return ["manifest is not a JSON object"];
  }

  if (typeof manifest.version !== "string" || manifest.version.trim() === "") {
    problems.push("version is missing or empty");
  } else if (expectedVersion) {
    const problem = versionProblem(manifest, expectedVersion);
    if (problem) problems.push(problem);
  }

  const keyId = pubkey ? minisignKeyId(pubkey) : null;
  if (pubkey && !keyId) problems.push("the app's updater pubkey is not a minisign public key");

  const version = String(expectedVersion ?? manifest.version).replace(/^v/, "");
  const downloadBase = endpoint?.replace(/\/latest\/download\/[^/]+$/, `/download/v${version}/`);

  const platforms = manifest.platforms;
  if (platforms === null || typeof platforms !== "object" || Array.isArray(platforms)) {
    return [...problems, "platforms is missing or not an object"];
  }

  for (const name of REQUIRED_PLATFORMS) {
    const entry = platforms[name];
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      problems.push(`platforms.${name} is missing`);
      continue;
    }
    if (typeof entry.signature !== "string" || entry.signature.trim() === "") {
      problems.push(`platforms.${name}.signature is missing or empty`);
    } else if (keyId) {
      const signedBy = minisignKeyId(entry.signature);
      if (signedBy !== keyId) {
        problems.push(
          `platforms.${name}.signature is from key ${signedBy ?? "(unreadable)"}, but the app only accepts ${keyId}`
        );
      }
    }
    if (typeof entry.url !== "string" || entry.url.trim() === "") {
      problems.push(`platforms.${name}.url is missing or empty`);
      continue;
    }
    const suffix = REQUIRED_SUFFIX[name];
    if (!entry.url.endsWith(suffix)) {
      problems.push(`platforms.${name}.url should point at a ${suffix} bundle, got "${entry.url}"`);
    }
    if (downloadBase && !entry.url.startsWith(downloadBase)) {
      problems.push(`platforms.${name}.url should start with ${downloadBase}, got "${entry.url}"`);
    }
  }

  return problems;
}

/**
 * Fetches the manifest, retrying while the release assets settle: a freshly
 * undrafted release can 404 on /releases/latest/download/ for a few seconds, or
 * that URL can still serve the previous release. Pass `expectedVersion` to wait
 * for the right one instead of failing a good release on a stale answer.
 */
export async function fetchManifest(
  url,
  { attempts = 6, delayMs = 5000, fetchImpl = fetch, sleep, expectedVersion } = {}
) {
  const wait = sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  let lastError = "";

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetchImpl(url, { redirect: "follow" });
      if (response.ok) {
        const manifest = await response.json();
        const stale = expectedVersion ? versionProblem(manifest, expectedVersion) : null;
        if (!stale) return manifest;
        lastError = stale;
      } else {
        lastError = `HTTP ${response.status}`;
      }
    } catch (err) {
      lastError = String(err);
    }
    if (attempt < attempts) await wait(delayMs);
  }

  throw new Error(`Could not get a usable manifest from ${url} after ${attempts} attempts: ${lastError}`);
}

/**
 * Loads a manifest from an http(s) URL or, for the draft release check that
 * runs before anything is public, a local file.
 */
export async function loadManifest(source, options = {}) {
  if (/^https?:/i.test(source)) return fetchManifest(source, options);
  const { readFile } = await import("node:fs/promises");
  return JSON.parse(await readFile(source, "utf8"));
}

/** Updater settings compiled into the app: `pubkey` and the polled `endpoint`. */
export async function loadUpdaterConfig() {
  const { readFile } = await import("node:fs/promises");
  const scripts = dirname(fileURLToPath(import.meta.url));
  const file = join(scripts, "..", "src-tauri", "tauri.conf.json");
  const { pubkey, endpoints } = JSON.parse(await readFile(file, "utf8")).plugins.updater;
  return { pubkey, endpoint: endpoints[0] };
}

// Entry point only when run as a script, so the exports stay importable.
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [url, tag] = process.argv.slice(2);
  if (!url) {
    console.error("usage: node scripts/verify-updater-manifest.mjs <manifest-url-or-file> [tag]");
    process.exit(2);
  }

  let manifest;
  try {
    manifest = await loadManifest(url, { expectedVersion: tag });
  } catch (err) {
    console.error(`Could not read the updater manifest: ${err.message ?? err}`);
    process.exit(1);
  }
  const problems = validateManifest(manifest, tag, await loadUpdaterConfig());

  if (problems.length > 0) {
    console.error(`Updater manifest at ${url} is not usable:`);
    for (const problem of problems) console.error(`  - ${problem}`);
    console.error("\nManifest was:\n" + JSON.stringify(manifest, null, 2));
    process.exit(1);
  }

  console.log(`Updater manifest OK (version ${manifest.version}):`);
  for (const name of REQUIRED_PLATFORMS) {
    console.log(`  - ${name} -> ${manifest.platforms[name].url}`);
  }
}
