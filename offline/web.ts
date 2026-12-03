// Package offline lets a web app be reloaded and opened without network. It has no root contract: the app
// shell exists only on the web, as the page side (`web`), its service worker (`web-worker`) and the build
// plugin that emits that worker (`vite`).

/**
 * Registers the app-shell worker (`startShellWorker`) so the app can be reloaded and opened without network.
 * Does nothing where service workers are unavailable; a failure leaves the app working online.
 */
export function registerOfflineShell(workerUrl: string): void {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
    return;
  }
  void navigator.serviceWorker
    .register(workerUrl, { scope: "/", updateViaCache: "none" })
    .then((registration) => {
      // A page kept open for days never navigates: look for a new version when it comes back.
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") {
          void registration.update().catch(() => undefined);
        }
      });
    })
    .catch(() => undefined);
}
