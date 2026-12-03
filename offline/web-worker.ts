/** Files of one build of the application. */
export interface ShellManifest {
  /** Changes with any file of the build. */
  version: string;
  /** Same-origin paths to precache; it must include "/", the page every navigation falls back to. */
  files: string[];
  /** Folder of content-hashed files: those of an older build are still served to the tabs that run it. */
  immutable: string;
  /** Path prefixes whose navigations are never answered with the page (server endpoints). */
  bypass: string[];
}

/** Subset of the service worker globals used here; the DOM and WebWorker type libraries cannot be mixed. */
export interface ShellWorkerScope {
  location: { origin: string };
  caches: CacheStorage;
  clients: { claim(): Promise<void> };
  skipWaiting(): Promise<void>;
  fetch(request: Request): Promise<Response>;
  addEventListener(type: "install" | "activate", listener: (event: LifecycleEvent) => void): void;
  addEventListener(type: "fetch", listener: (event: ShellFetchEvent) => void): void;
}

interface LifecycleEvent {
  waitUntil(promise: Promise<unknown>): void;
}

interface ShellFetchEvent {
  request: Request;
  respondWith(response: Promise<Response>): void;
}

const CACHE_PREFIX = "ts-kit-shell-";
/** A network that does not answer a navigation in this time counts as no network. */
const NAVIGATION_TIMEOUT_MS = 4000;

/**
 * Body of the app-shell service worker. Navigations go to the network first, so a connected user always gets
 * the latest build; without network they get the precached page. Only the files of the manifest are cached:
 * never other responses, so no API data reaches the cache. A new build takes over without reloading any tab.
 */
export function startShellWorker(
  manifest: ShellManifest,
  scope: ShellWorkerScope = self as unknown as ShellWorkerScope,
): void {
  const name = `${CACHE_PREFIX}${manifest.version}`;
  const files = new Set(manifest.files);

  const install = async () => {
    const cache = await scope.caches.open(name);
    await cache.addAll(
      manifest.files.map(
        (file) => new Request(new URL(file, scope.location.origin), { cache: "reload" }),
      ),
    );
    await scope.skipWaiting();
  };

  const activate = async () => {
    const older = (await scope.caches.keys()).filter(
      (key) => key.startsWith(CACHE_PREFIX) && key !== name,
    );
    // The previous build stays for the tabs that still run it.
    await Promise.all(older.slice(0, -1).map((key) => scope.caches.delete(key)));
    await scope.clients.claim();
  };

  const navigate = async (request: Request): Promise<Response> => {
    const page = await (await scope.caches.open(name)).match("/");
    const network = scope.fetch(request);
    if (!page) {
      return network;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<Response>((resolve) => {
      timer = setTimeout(() => resolve(page), NAVIGATION_TIMEOUT_MS);
    });
    return Promise.race([
      network.then((response) => (response.status < 500 ? response : page)),
      timeout,
    ])
      .catch(() => page)
      .finally(() => clearTimeout(timer));
  };

  const file = async (request: Request, path: string): Promise<Response> =>
    (await (await scope.caches.open(name)).match(path)) ??
    (await scope.caches.match(path)) ??
    scope.fetch(request);

  scope.addEventListener("install", (event) => event.waitUntil(install()));
  scope.addEventListener("activate", (event) => event.waitUntil(activate()));
  scope.addEventListener("fetch", (event) => {
    const { request } = event;
    const url = new URL(request.url);
    if (request.method !== "GET" || url.origin !== scope.location.origin) {
      return;
    }
    if (request.mode === "navigate") {
      if (!manifest.bypass.some((prefix) => url.pathname.startsWith(prefix))) {
        event.respondWith(navigate(request));
      }
    } else if (files.has(url.pathname) || url.pathname.startsWith(manifest.immutable)) {
      event.respondWith(file(request, url.pathname));
    }
  });
}
