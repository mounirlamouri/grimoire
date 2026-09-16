import { createContext, useContext, useState, useCallback, type ReactNode } from "react";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";

export type UpdateStatus =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "up-to-date" }
  | { kind: "available"; update: Update }
  | { kind: "downloading"; percent: number }
  | { kind: "ready" }
  | { kind: "error"; message: string };

export interface AppUpdate {
  status: UpdateStatus;
  runCheck: (options?: { silent?: boolean }) => Promise<void>;
  install: (update: Update) => Promise<void>;
  restart: () => Promise<void>;
}

/**
 * Drives the in-app update flow: check, download and install, restart.
 *
 * A failed check is always logged, so the reason ends up in the devtools
 * console instead of vanishing. Callers decide whether it is also worth
 * showing: `runCheck({ silent: true })` leaves the UI as it was, which is what
 * the automatic check on startup wants — a routine check that can't reach
 * GitHub shouldn't greet the user with an error on every launch.
 */
function useAppUpdateState(): AppUpdate {
  const [status, setStatus] = useState<UpdateStatus>({ kind: "idle" });

  const runCheck = useCallback(async (options: { silent?: boolean } = {}) => {
    setStatus({ kind: "checking" });
    try {
      const update = await check();
      setStatus(update ? { kind: "available", update } : { kind: "up-to-date" });
    } catch (err) {
      console.warn("Update check failed:", err);
      setStatus(options.silent ? { kind: "idle" } : { kind: "error", message: String(err) });
    }
  }, []);

  const install = useCallback(async (update: Update) => {
    try {
      setStatus({ kind: "downloading", percent: 0 });
      let totalLength = 0;
      let downloaded = 0;
      let lastPercent = 0;
      await update.downloadAndInstall((event) => {
        if (event.event === "Started" && event.data.contentLength) {
          totalLength = event.data.contentLength;
        } else if (event.event === "Progress") {
          downloaded += event.data.chunkLength;
          if (totalLength > 0) {
            const percent = Math.round((downloaded / totalLength) * 100);
            if (percent !== lastPercent) {
              lastPercent = percent;
              setStatus({ kind: "downloading", percent });
            }
          }
        }
      });
      setStatus({ kind: "ready" });
    } catch (err) {
      console.warn("Update download failed:", err);
      setStatus({ kind: "error", message: String(err) });
    }
  }, []);

  const restart = useCallback(async () => {
    try {
      await relaunch();
    } catch (err) {
      console.warn("Restart after update failed:", err);
      setStatus({ kind: "error", message: String(err) });
    }
  }, []);

  return { status, runCheck, install, restart };
}

const AppUpdateContext = createContext<AppUpdate | null>(null);

/**
 * Holds the update state for the whole app.
 *
 * There is deliberately one instance: the banner and the Settings page both
 * drive the same update. Separate instances would let Settings install an
 * update while the banner still offered it, and — because Settings unmounts
 * when the user switches tabs — would throw away the "Restart to apply" step
 * of a download that had already finished.
 */
export function AppUpdateProvider({ children }: { children: ReactNode }) {
  return (
    <AppUpdateContext.Provider value={useAppUpdateState()}>{children}</AppUpdateContext.Provider>
  );
}

export function useAppUpdate(): AppUpdate {
  const value = useContext(AppUpdateContext);
  if (!value) throw new Error("useAppUpdate must be used inside an AppUpdateProvider");
  return value;
}
