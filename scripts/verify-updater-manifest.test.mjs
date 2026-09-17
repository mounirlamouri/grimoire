import { describe, it, expect, vi } from "vitest";
import {
  validateManifest,
  fetchManifest,
  loadManifest,
  loadUpdaterConfig,
  minisignKeyId,
  REQUIRED_PLATFORMS,
} from "./verify-updater-manifest.mjs";

const ENDPOINT =
  "https://github.com/mounirlamouri/grimoire/releases/latest/download/latest.json";
const DOWNLOADS = "https://github.com/mounirlamouri/grimoire/releases/download/v0.4.0/";

/** A minisign file as Tauri stores it, holding `size` bytes after the key ID. */
function makeMinisign(keyId, size) {
  const id = Buffer.from(keyId, "hex").reverse();
  const payload = Buffer.concat([Buffer.from("Ed"), id, Buffer.alloc(size)]).toString("base64");
  return Buffer.from(`untrusted comment: test\n${payload}\n`).toString("base64");
}

const KEY_ID = "0123456789ABCDEF";
const PUBKEY = makeMinisign(KEY_ID, 32);
const SIGNATURE = makeMinisign(KEY_ID, 64);
const APP = { pubkey: PUBKEY, endpoint: ENDPOINT };

/** A manifest shaped like the one tauri-action publishes. */
function makeManifest(overrides = {}) {
  const entry = (file) => ({ signature: SIGNATURE, url: DOWNLOADS + file });
  return {
    version: "0.4.0",
    pub_date: "2026-09-16T00:00:00Z",
    platforms: {
      "windows-x86_64": entry("grimoire_0.4.0_x64-setup.exe"),
      "windows-x86_64-nsis": entry("grimoire_0.4.0_x64-setup.exe"),
      "windows-x86_64-msi": entry("grimoire_0.4.0_x64_en-US.msi"),
      "linux-x86_64": entry("grimoire_0.4.0_amd64.AppImage"),
      "linux-x86_64-appimage": entry("grimoire_0.4.0_amd64.AppImage"),
      "linux-x86_64-deb": entry("grimoire_0.4.0_amd64.deb"),
      "linux-x86_64-rpm": entry("grimoire-0.4.0-1.x86_64.rpm"),
    },
    ...overrides,
  };
}

describe("validateManifest", () => {
  it("accepts a well-formed manifest", () => {
    expect(validateManifest(makeManifest())).toEqual([]);
    expect(validateManifest(makeManifest(), "v0.4.0", APP)).toEqual([]);
  });

  it("accepts a matching tag with or without the v prefix", () => {
    expect(validateManifest(makeManifest(), "v0.4.0")).toEqual([]);
    expect(validateManifest(makeManifest(), "0.4.0")).toEqual([]);
  });

  it("rejects a manifest built from a different version than the tag", () => {
    const problems = validateManifest(makeManifest(), "v0.5.0");
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/version is "0\.4\.0", expected "0\.5\.0"/);
  });

  // The v0.3.0 failure: no manifest, so nothing to validate at all.
  it("rejects a non-object, which is what a 404 body parses to", () => {
    expect(validateManifest(null)).toEqual(["manifest is not a JSON object"]);
    expect(validateManifest("Not Found")).toEqual(["manifest is not a JSON object"]);
    expect(validateManifest([])).toEqual(["manifest is not a JSON object"]);
  });

  it("reports a manifest with no platforms block", () => {
    const problems = validateManifest({ version: "0.4.0" });
    expect(problems).toContain("platforms is missing or not an object");
  });

  it.each(REQUIRED_PLATFORMS)("reports %s missing", (platform) => {
    const manifest = makeManifest();
    delete manifest.platforms[platform];

    expect(validateManifest(manifest)).toContain(`platforms.${platform} is missing`);
  });

  it("reports an entry with no signature, which is what an unsigned build yields", () => {
    const manifest = makeManifest();
    manifest.platforms["linux-x86_64"].signature = "";

    expect(validateManifest(manifest)).toContain(
      "platforms.linux-x86_64.signature is missing or empty"
    );
  });

  // Guards updaterJsonPreferNsis: without it tauri-action makes the .msi the
  // generic Windows entry.
  it("rejects a Windows entry pointing at the MSI instead of the NSIS bundle", () => {
    const manifest = makeManifest();
    manifest.platforms["windows-x86_64"].url =
      "https://github.com/mounirlamouri/grimoire/releases/download/v0.4.0/grimoire_0.4.0_x64_en-US.msi";

    const problems = validateManifest(manifest);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/should point at a \.exe bundle/);
  });

  it("rejects a Linux entry pointing at the deb instead of the AppImage", () => {
    const manifest = makeManifest();
    manifest.platforms["linux-x86_64"].url =
      "https://github.com/mounirlamouri/grimoire/releases/download/v0.4.0/grimoire_0.4.0_amd64.deb";

    expect(validateManifest(manifest)).toEqual([
      'platforms.linux-x86_64.url should point at a .AppImage bundle, got "https://github.com/mounirlamouri/grimoire/releases/download/v0.4.0/grimoire_0.4.0_amd64.deb"',
    ]);
  });

  // Installed copies read their installer's own entry before the generic one.
  it("rejects an installer entry pointing at another installer's bundle", () => {
    const manifest = makeManifest();
    manifest.platforms["windows-x86_64-nsis"].url = `${DOWNLOADS}grimoire_0.4.0_x64_en-US.msi`;

    const problems = validateManifest(manifest);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/windows-x86_64-nsis\.url should point at a \.exe bundle/);
  });

  it("rejects a signature from a key the app doesn't trust", () => {
    const manifest = makeManifest();
    manifest.platforms["linux-x86_64-deb"].signature = makeMinisign("FEDCBA9876543210", 64);

    expect(validateManifest(manifest, "v0.4.0", APP)).toEqual([
      "platforms.linux-x86_64-deb.signature is from key FEDCBA9876543210, but the app only accepts 0123456789ABCDEF",
    ]);
  });

  it("rejects a signature that isn't a minisign one", () => {
    const manifest = makeManifest();
    manifest.platforms["linux-x86_64"].signature = "dW50cnVzdGVk";

    const problems = validateManifest(manifest, "v0.4.0", APP);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/signature is from key \(unreadable\)/);
  });

  // Draft assets live under a temporary "untagged-" URL that stops working
  // once the release is published.
  it.each([
    ["a draft", "https://github.com/mounirlamouri/grimoire/releases/download/untagged-abc123/"],
    ["another release", "https://github.com/mounirlamouri/grimoire/releases/download/v0.3.0/"],
    ["another repository", "https://github.com/someone/grimoire/releases/download/v0.4.0/"],
  ])("rejects a download from %s", (_, base) => {
    const manifest = makeManifest();
    manifest.platforms["linux-x86_64"].url = `${base}grimoire_0.4.0_amd64.AppImage`;

    const problems = validateManifest(manifest, "v0.4.0", APP);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`should start with ${DOWNLOADS}`);
  });

  it("collects every problem rather than stopping at the first", () => {
    const problems = validateManifest({ version: "", platforms: { "windows-x86_64": {} } });

    expect(problems).toContain("version is missing or empty");
    expect(problems).toContain("platforms.windows-x86_64.signature is missing or empty");
    expect(problems).toContain("platforms.windows-x86_64.url is missing or empty");
    expect(problems).toContain("platforms.linux-x86_64 is missing");
  });
});

describe("minisignKeyId", () => {
  // The app's own key names its ID in the comment line, which is an
  // independent check of the byte order.
  it("reads the ID of the key compiled into the app", async () => {
    const { pubkey, endpoint } = await loadUpdaterConfig();
    const comment = Buffer.from(pubkey, "base64").toString("utf8").split("\n")[0];

    expect(comment).toContain(minisignKeyId(pubkey));
    expect(endpoint).toBe(ENDPOINT);
  });

  it("returns null for anything else", () => {
    expect(minisignKeyId("")).toBeNull();
    expect(minisignKeyId("dW50cnVzdGVk")).toBeNull();
  });
});

describe("fetchManifest", () => {
  const sleep = () => Promise.resolve();

  it("returns the parsed manifest on the first success", async () => {
    const manifest = makeManifest();
    const fetchImpl = vi.fn(async () => ({ ok: true, json: async () => manifest }));

    expect(await fetchManifest("https://example.test/latest.json", { fetchImpl, sleep })).toEqual(
      manifest
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  // A freshly undrafted release can 404 on /releases/latest/download/ while
  // the assets settle, so a single 404 must not fail the release.
  it("retries a 404 and succeeds once the asset appears", async () => {
    const manifest = makeManifest();
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 404 })
      .mockResolvedValueOnce({ ok: true, json: async () => manifest });

    expect(
      await fetchManifest("https://example.test/latest.json", { fetchImpl, sleep, attempts: 3 })
    ).toEqual(manifest);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  // /releases/latest/ can lag behind a release that was just published, and
  // the workflow puts the release back to draft when this check fails.
  it("retries while the endpoint still serves the previous release", async () => {
    const previous = makeManifest({ version: "0.3.9" });
    const manifest = makeManifest();
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, json: async () => previous })
      .mockResolvedValueOnce({ ok: true, json: async () => manifest });

    expect(
      await fetchManifest("https://example.test/latest.json", {
        fetchImpl,
        sleep,
        attempts: 3,
        expectedVersion: "v0.4.0",
      })
    ).toEqual(manifest);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("fails if the endpoint never moves on from the previous release", async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      json: async () => makeManifest({ version: "0.3.9" }),
    }));

    await expect(
      fetchManifest("https://example.test/latest.json", {
        fetchImpl,
        sleep,
        attempts: 3,
        expectedVersion: "v0.4.0",
      })
    ).rejects.toThrow(/after 3 attempts: version is "0\.3\.9", expected "0\.4\.0"/);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("gives up after the last attempt and names the failure", async () => {
    const fetchImpl = vi.fn(async () => ({ ok: false, status: 404 }));

    await expect(
      fetchManifest("https://example.test/latest.json", { fetchImpl, sleep, attempts: 3 })
    ).rejects.toThrow(/after 3 attempts: HTTP 404/);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("retries a network error too", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("ECONNRESET");
    });

    await expect(
      fetchManifest("https://example.test/latest.json", { fetchImpl, sleep, attempts: 2 })
    ).rejects.toThrow(/ECONNRESET/);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe("loadManifest", () => {
  it("reads a local file, which is how the draft release is checked", async () => {
    const { writeFile, mkdtemp } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");

    const dir = await mkdtemp(join(tmpdir(), "grimoire-manifest-"));
    const file = join(dir, "latest.json");
    await writeFile(file, JSON.stringify(makeManifest()), "utf8");

    const manifest = await loadManifest(file);
    expect(validateManifest(manifest, "v0.4.0")).toEqual([]);
  });

  it("fetches an http source instead of reading it as a path", async () => {
    const manifest = makeManifest();
    const fetchImpl = vi.fn(async () => ({ ok: true, json: async () => manifest }));

    expect(
      await loadManifest("https://example.test/latest.json", { fetchImpl, sleep: () => Promise.resolve() })
    ).toEqual(manifest);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
