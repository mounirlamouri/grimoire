import { useState, useEffect } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useAppUpdate } from "../hooks/useAppUpdate";

/** Where to get a new version by hand when the in-app update fails. */
const RELEASES_URL = "https://github.com/mounirlamouri/grimoire/releases/latest";

/**
 * Checks for a new Grimoire release on startup and offers to install it.
 *
 * The check is silent: only an update actually being available (or a download
 * the user started going wrong) puts anything on screen. A check that fails is
 * logged by `useAppUpdate`; Settings has a "Check for updates" button that
 * reports the reason on demand.
 *
 * Dev builds skip the check — they are run from the build tree, not installed,
 * so there is nothing for the updater to replace.
 */
export function AppUpdateBanner() {
  const { status, runCheck, install, restart } = useAppUpdate();
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    if (import.meta.env.DEV) return;
    runCheck({ silent: true });
  }, [runCheck]);

  const handleInstall = () => {
    if (status.kind !== "available") return;
    install(status.update);
  };

  const handleRetry = () => {
    setDismissed(false);
    runCheck();
  };

  if (dismissed) return null;
  if (status.kind === "idle" || status.kind === "checking" || status.kind === "up-to-date") {
    return null;
  }

  const showDismiss = status.kind !== "downloading";

  return (
    <div className="flex items-center gap-3 border-b border-[var(--teal-dim)]/30 bg-[var(--teal)]/10 px-6 py-2 text-sm">
      {status.kind === "available" && (
        <>
          <span className="text-[var(--teal)]">
            A new version ({status.update.version}) is available.
          </span>
          <button
            onClick={handleInstall}
            className="rounded bg-[var(--teal)] px-3 py-1 text-xs font-medium text-white transition hover:brightness-110"
          >
            Download &amp; Install
          </button>
        </>
      )}

      {status.kind === "downloading" && (
        <>
          <span className="text-[var(--teal)]">
            Downloading update... {status.percent}%
          </span>
          <div className="h-1.5 flex-1 rounded-full bg-white/10">
            <div
              className="h-full rounded-full bg-[var(--teal)] transition-all"
              style={{ width: `${status.percent}%` }}
            />
          </div>
        </>
      )}

      {status.kind === "ready" && (
        <>
          <span className="text-[var(--teal)]">
            Update installed. Restart to apply.
          </span>
          <button
            onClick={restart}
            className="rounded bg-[var(--teal)] px-3 py-1 text-xs font-medium text-white transition hover:brightness-110"
          >
            Restart Now
          </button>
        </>
      )}

      {status.kind === "error" && (
        <>
          <span className="text-red-400">
            Update failed: {status.message}
          </span>
          <button
            onClick={handleRetry}
            className="rounded bg-[var(--teal)] px-3 py-1 text-xs font-medium text-white transition hover:brightness-110"
          >
            Retry
          </button>
          <button
            onClick={() => openUrl(RELEASES_URL).catch(() => {})}
            className="whitespace-nowrap text-xs text-[var(--teal)] underline hover:brightness-110"
          >
            Download manually
          </button>
        </>
      )}

      {showDismiss && (
        <button
          onClick={() => setDismissed(true)}
          className="ml-auto text-[var(--text-secondary)] hover:text-white"
          aria-label="Dismiss"
        >
          &times;
        </button>
      )}
    </div>
  );
}
