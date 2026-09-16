import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import { SettingsPage } from "./SettingsPage";
import { AppUpdateProvider } from "../hooks/useAppUpdate";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-updater", () => ({ check: vi.fn() }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: vi.fn(() => Promise.resolve()) }));

import { invoke } from "@tauri-apps/api/core";
import { check } from "@tauri-apps/plugin-updater";

const mockInvoke = invoke as ReturnType<typeof vi.fn>;
const mockCheck = check as ReturnType<typeof vi.fn>;

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

type Backend = Record<string, unknown>;

/**
 * Routes invoke() by command name. A function value is called with the
 * command args; throwing from it rejects the invoke like a Rust Err would.
 */
function mockBackend(overrides: Backend = {}): Backend {
  const backend: Backend = {
    get_addon_path: "C:/AddOns",
    get_sync_interval: 2,
    get_staleness_warning_days: 180,
    get_staleness_error_days: 365,
    get_hide_staleness_warnings: false,
    get_autostart_status: "disabled",
    get_start_minimized_on_autostart: true,
    ...overrides,
  };
  mockInvoke.mockImplementation((cmd: string, args?: Record<string, unknown>) => {
    const value = backend[cmd];
    if (typeof value === "function") {
      try {
        return Promise.resolve(value(args));
      } catch (err) {
        return Promise.reject(err);
      }
    }
    return Promise.resolve(value);
  });
  return backend;
}

async function renderSettings() {
  render(
    <AppUpdateProvider>
      <SettingsPage />
    </AppUpdateProvider>
  );
  // All mocked getters resolve together; wait for one to know they have.
  await screen.findByText("Path detected");
  return {
    autostart: screen.getByLabelText("Launch Grimoire when I sign in"),
    minimized: screen.getByLabelText("Start minimized to the system tray"),
  };
}

function callsTo(cmd: string) {
  return mockInvoke.mock.calls.filter(([name]) => name === cmd);
}

describe("SettingsPage startup", () => {
  it("shows launch at login off when the OS has no entry", async () => {
    mockBackend();
    const { autostart, minimized } = await renderSettings();

    expect(autostart).not.toBeChecked();
    expect(minimized).toBeDisabled();
    expect(screen.queryByText(/Turned off in your system's startup settings/)).toBeNull();
  });

  it("shows launch at login on and the minimized preference when enabled", async () => {
    mockBackend({ get_autostart_status: "enabled", get_start_minimized_on_autostart: false });
    const { autostart, minimized } = await renderSettings();

    await waitFor(() => expect(autostart).toBeChecked());
    expect(minimized).toBeEnabled();
    expect(minimized).not.toBeChecked();
  });

  it("explains when the system has disabled the entry", async () => {
    mockBackend({ get_autostart_status: "disabled_by_system" });
    const { autostart, minimized } = await renderSettings();

    expect(
      await screen.findByText(/Turned off in your system's startup settings/)
    ).toBeInTheDocument();
    expect(autostart).not.toBeChecked();
    expect(minimized).toBeDisabled();
  });

  it("enables launch at login and re-reads the OS status", async () => {
    const backend: Backend = mockBackend({
      set_autostart_enabled: ({ enabled }: { enabled: boolean }) => {
        backend.get_autostart_status = enabled ? "enabled" : "disabled";
      },
    });
    const { autostart, minimized } = await renderSettings();

    fireEvent.click(autostart);

    await waitFor(() => expect(callsTo("get_autostart_status")).toHaveLength(2));
    expect(mockInvoke).toHaveBeenCalledWith("set_autostart_enabled", { enabled: true });
    await waitFor(() => expect(autostart).toBeChecked());
    expect(minimized).toBeEnabled();
    expect(screen.getByText("Saved")).toBeInTheDocument();
  });

  it("disables launch at login", async () => {
    const backend: Backend = mockBackend({
      get_autostart_status: "enabled",
      set_autostart_enabled: ({ enabled }: { enabled: boolean }) => {
        backend.get_autostart_status = enabled ? "enabled" : "disabled";
      },
    });
    const { autostart, minimized } = await renderSettings();
    await waitFor(() => expect(autostart).toBeChecked());

    fireEvent.click(autostart);

    await waitFor(() => expect(callsTo("get_autostart_status")).toHaveLength(2));
    expect(mockInvoke).toHaveBeenCalledWith("set_autostart_enabled", { enabled: false });
    expect(autostart).not.toBeChecked();
    expect(minimized).toBeDisabled();
  });

  it("reverts the checkbox and shows the error when enabling fails", async () => {
    mockBackend({
      set_autostart_enabled: () => {
        throw "Failed to access registry key: access denied";
      },
    });
    const { autostart } = await renderSettings();

    fireEvent.click(autostart);

    expect(
      await screen.findByText("Error: Failed to access registry key: access denied")
    ).toBeInTheDocument();
    expect(autostart).not.toBeChecked();
    expect(autostart).toBeEnabled();
    expect(callsTo("get_autostart_status")).toHaveLength(1);
  });

  it("saves the start minimized preference", async () => {
    mockBackend({ get_autostart_status: "enabled" });
    const { autostart, minimized } = await renderSettings();
    await waitFor(() => expect(autostart).toBeChecked());
    expect(minimized).toBeChecked();

    fireEvent.click(minimized);

    await waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith("set_start_minimized_on_autostart", {
        minimized: false,
      })
    );
    expect(minimized).not.toBeChecked();
    expect(callsTo("set_autostart_enabled")).toHaveLength(0);
  });
});

describe("SettingsPage logs", () => {
  it("opens the logs folder", async () => {
    mockBackend({ open_logs_folder: null });
    await renderSettings();

    fireEvent.click(screen.getByRole("button", { name: "Open logs folder" }));

    await waitFor(() => expect(callsTo("open_logs_folder")).toHaveLength(1));
    expect(mockInvoke).toHaveBeenCalledWith("open_logs_folder");
    expect(screen.queryByText(/^Error:/)).toBeNull();
  });

  it("shows the error when the logs folder cannot be opened", async () => {
    mockBackend({
      open_logs_folder: () => {
        throw "Failed to open logs folder C:/Grimoire/logs: no file manager";
      },
    });
    await renderSettings();

    fireEvent.click(screen.getByRole("button", { name: "Open logs folder" }));

    expect(
      await screen.findByText("Error: Failed to open logs folder C:/Grimoire/logs: no file manager")
    ).toBeInTheDocument();
  });

  it("clears a previous error when opening succeeds", async () => {
    let fail = true;
    mockBackend({
      open_logs_folder: () => {
        if (fail) throw "Failed to open logs folder";
      },
    });
    await renderSettings();
    const button = screen.getByRole("button", { name: "Open logs folder" });

    fireEvent.click(button);
    expect(await screen.findByText("Error: Failed to open logs folder")).toBeInTheDocument();

    fail = false;
    fireEvent.click(button);

    await waitFor(() => expect(callsTo("open_logs_folder")).toHaveLength(2));
    await waitFor(() =>
      expect(screen.queryByText("Error: Failed to open logs folder")).toBeNull()
    );
  });
});

describe("SettingsPage app updates", () => {
  it("reports why a check failed, unlike the silent check on startup", async () => {
    mockBackend();
    mockCheck.mockRejectedValue(
      new Error("update endpoint did not respond with a successful status code")
    );
    await renderSettings();

    fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));

    expect(
      await screen.findByText(/Error:.*update endpoint did not respond/)
    ).toBeInTheDocument();
  });

  it("says so when there is no new version", async () => {
    mockBackend();
    mockCheck.mockResolvedValue(null);
    await renderSettings();

    fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));

    expect(await screen.findByText("Grimoire is up to date")).toBeInTheDocument();
  });

  it("offers to install the version it found", async () => {
    mockBackend();
    mockCheck.mockResolvedValue({ version: "1.2.3", downloadAndInstall: vi.fn() });
    await renderSettings();

    fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));

    expect(await screen.findByText("Version 1.2.3 is available")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Download & Install" })).toBeInTheDocument();
  });

  // The old version keeps running until the restart, so another check would
  // find the same update and replace "Restart Now" with "Download & Install".
  it("only offers a restart once the update is installed", async () => {
    mockBackend();
    mockCheck.mockResolvedValue({
      version: "1.2.3",
      downloadAndInstall: vi.fn(() => Promise.resolve()),
    });
    await renderSettings();

    fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
    fireEvent.click(await screen.findByRole("button", { name: "Download & Install" }));

    expect(await screen.findByRole("button", { name: "Restart Now" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Check for updates" })).toBeDisabled();
  });
});
