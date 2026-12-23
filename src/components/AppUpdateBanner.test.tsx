import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import type { Update } from "@tauri-apps/plugin-updater";
import { AppUpdateBanner } from "./AppUpdateBanner";
import { AppUpdateProvider } from "../hooks/useAppUpdate";

vi.mock("@tauri-apps/plugin-updater", () => ({ check: vi.fn() }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: vi.fn(() => Promise.resolve()) }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));

import { check } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { openUrl } from "@tauri-apps/plugin-opener";

const mockCheck = check as ReturnType<typeof vi.fn>;
const mockRelaunch = relaunch as ReturnType<typeof vi.fn>;
const mockOpenUrl = openUrl as ReturnType<typeof vi.fn>;

beforeEach(() => {
  // The banner skips its startup check in dev builds, and vitest runs as one.
  vi.stubEnv("DEV", false);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

/** The banner reads the app-wide update state, so it needs the provider. */
function renderBanner() {
  return render(
    <AppUpdateProvider>
      <AppUpdateBanner />
    </AppUpdateProvider>
  );
}

/** A stand-in for the plugin's Update, with only what the banner touches. */
function makeUpdate(overrides: Partial<Update> = {}): Update {
  return {
    version: "0.4.0",
    currentVersion: "0.3.0",
    downloadAndInstall: vi.fn(() => Promise.resolve()),
    ...overrides,
  } as unknown as Update;
}

describe("AppUpdateBanner available update", () => {
  it("shows the new version and an install button", async () => {
    mockCheck.mockResolvedValue(makeUpdate({ version: "1.2.3" }));
    renderBanner();

    expect(await screen.findByText(/A new version \(1\.2\.3\) is available\./)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Download & Install" })).toBeInTheDocument();
  });

  it("stays hidden when the app is already up to date", async () => {
    mockCheck.mockResolvedValue(null);
    renderBanner();

    await waitFor(() => expect(mockCheck).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: "Download & Install" })).toBeNull();
    expect(screen.queryByText(/Update failed/)).toBeNull();
  });

  it("can be dismissed", async () => {
    mockCheck.mockResolvedValue(makeUpdate());
    renderBanner();

    fireEvent.click(await screen.findByLabelText("Dismiss"));
    expect(screen.queryByText(/A new version/)).toBeNull();
  });
});

describe("AppUpdateBanner failed check", () => {
  it("logs the reason instead of discarding it, and does not nag the user", async () => {
    const failure = new Error("update endpoint did not respond with a successful status code");
    mockCheck.mockRejectedValue(failure);
    renderBanner();

    // The reason reaches the console (and so the devtools/log), which is the
    // only trace the old `catch {}` left behind: none.
    await waitFor(() =>
      expect(console.warn).toHaveBeenCalledWith("Update check failed:", failure),
    );

    // A routine startup check that fails must not put an error on screen.
    expect(screen.queryByText(/Update failed/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("does not check at all in a dev build", async () => {
    vi.stubEnv("DEV", true);
    mockCheck.mockResolvedValue(makeUpdate());
    renderBanner();

    await waitFor(() => expect(mockCheck).not.toHaveBeenCalled());
    expect(screen.queryByText(/A new version/)).toBeNull();
  });
});

describe("AppUpdateBanner download", () => {
  it("shows download progress, then offers a restart", async () => {
    // Resolved by the test, so the intermediate state is observable: a
    // downloadAndInstall that resolves immediately would only ever show the
    // finished banner and assert nothing about the percentage.
    let finishDownload!: () => void;
    const update = makeUpdate({
      downloadAndInstall: vi.fn((onEvent: (e: unknown) => void) => {
        onEvent({ event: "Started", data: { contentLength: 200 } });
        onEvent({ event: "Progress", data: { chunkLength: 100 } });
        return new Promise<void>((resolve) => {
          finishDownload = resolve;
        });
      }),
    } as Partial<Update>);
    mockCheck.mockResolvedValue(update);
    renderBanner();

    fireEvent.click(await screen.findByRole("button", { name: "Download & Install" }));

    // 100 of 200 bytes.
    expect(await screen.findByText("Downloading update... 50%")).toBeInTheDocument();

    finishDownload();

    expect(await screen.findByText(/Update installed\. Restart to apply\./)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Restart Now" }));
    await waitFor(() => expect(mockRelaunch).toHaveBeenCalled());
  });

  it("shows the error with a Retry button when the download fails", async () => {
    const update = makeUpdate({
      downloadAndInstall: vi.fn(() => Promise.reject(new Error("connection reset"))),
    } as Partial<Update>);
    mockCheck.mockResolvedValue(update);
    renderBanner();

    fireEvent.click(await screen.findByRole("button", { name: "Download & Install" }));

    expect(await screen.findByText(/Update failed:.*connection reset/)).toBeInTheDocument();

    // Retry runs a user-initiated check, so this time a failure is shown.
    mockCheck.mockRejectedValue(new Error("still offline"));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText(/Update failed:.*still offline/)).toBeInTheDocument();
  });

  it("links to the releases page only when the update fails", async () => {
    mockOpenUrl.mockResolvedValue(undefined);
    const update = makeUpdate({
      downloadAndInstall: vi.fn(() => Promise.reject(new Error("Failed to install package"))),
    } as Partial<Update>);
    mockCheck.mockResolvedValue(update);
    renderBanner();

    const install = await screen.findByRole("button", { name: "Download & Install" });
    expect(screen.queryByRole("button", { name: "Download manually" })).toBeNull();
    fireEvent.click(install);

    fireEvent.click(await screen.findByRole("button", { name: "Download manually" }));
    expect(mockOpenUrl).toHaveBeenCalledWith(
      "https://github.com/mounirlamouri/grimoire/releases/latest"
    );
  });
});
