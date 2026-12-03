// @vitest-environment happy-dom

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { offlineShell, type ShellBuildOutput } from "./vite.ts";
import { registerOfflineShell } from "./web.ts";
import { type ShellManifest, type ShellWorkerScope, startShellWorker } from "./web-worker.ts";

const ORIGIN = "https://app.test";
const MANIFEST: ShellManifest = {
  version: "v3",
  files: ["/", "/assets/app-3.js", "/favicon.png"],
  immutable: "/assets/",
  bypass: ["/v1/"],
};

describe("offline shell worker", () => {
  it("precaches the build, takes over and keeps only the previous one", async () => {
    const worker = startWorker({ "ts-kit-shell-v1": {}, "ts-kit-shell-v2": {}, other: {} });

    await worker.lifecycle("install");
    await worker.lifecycle("activate");

    expect([...worker.stores.keys()]).toEqual(["ts-kit-shell-v2", "other", "ts-kit-shell-v3"]);
    expect([...(worker.stores.get("ts-kit-shell-v3")?.keys() ?? [])]).toEqual(MANIFEST.files);
    expect(worker.skipped).toBe(1);
    expect(worker.claimed).toBe(1);
  });

  it("serves navigations from the network first and the page without it", async () => {
    const tests = [
      { name: "online", network: async () => new Response("fresh"), want: "fresh" },
      {
        name: "offline",
        network: async () => Promise.reject(new TypeError("offline")),
        want: "/",
      },
      { name: "server down", network: async () => new Response("", { status: 503 }), want: "/" },
    ];
    for (const test of tests) {
      const worker = startWorker({}, test.network);
      await worker.lifecycle("install");

      const response = await worker.request("/agenda", "navigate");

      expect(await response?.text(), test.name).toBe(test.want);
    }
  });

  it("falls back to the page when the network does not answer", async () => {
    vi.useFakeTimers();
    const worker = startWorker({}, () => new Promise<Response>(() => undefined));
    await worker.lifecycle("install");

    const response = worker.request("/", "navigate");
    await vi.advanceTimersByTimeAsync(4000);

    expect(await (await response)?.text()).toBe("/");
    vi.useRealTimers();
  });

  it("answers only build files and never caches other responses", async () => {
    const worker = startWorker(
      { "ts-kit-shell-v2": { "/assets/old-2.js": "old" } },
      async () => new Response("network"),
    );
    await worker.lifecycle("install");
    const tests = [
      { name: "build file", path: "/assets/app-3.js", want: "/assets/app-3.js" },
      { name: "file of the previous build", path: "/assets/old-2.js", want: "old" },
      { name: "unknown hashed file", path: "/assets/new-4.js", want: "network" },
      { name: "api", path: "/v1/session", want: undefined },
      { name: "public api", path: "/public/v1/matches", want: undefined },
    ];
    for (const test of tests) {
      const response = await worker.request(test.path);
      expect(await response?.text(), test.name).toBe(test.want);
    }
    await expect(worker.request("/v1/export", "navigate")).resolves.toBeUndefined();
    await expect(worker.request("/", "cors", "https://api.test")).resolves.toBeUndefined();
    expect([...(worker.stores.get("ts-kit-shell-v3")?.keys() ?? [])]).toEqual(MANIFEST.files);
  });

  it("registers the worker for the whole origin and checks for updates on return", async () => {
    const update = vi.fn(async () => undefined);
    const register = vi.fn(async () => ({ update }));
    vi.stubGlobal("navigator", { serviceWorker: { register } });

    registerOfflineShell("/app-worker.js");
    await vi.waitFor(() => {
      document.dispatchEvent(new Event("visibilitychange"));
      expect(update).toHaveBeenCalled();
    });

    expect(register).toHaveBeenCalledWith("/app-worker.js", {
      scope: "/",
      updateViaCache: "none",
    });
    vi.stubGlobal("navigator", {});
    expect(() => registerOfflineShell("/app-worker.js")).not.toThrow();
    vi.unstubAllGlobals();
  });
});

describe("offline shell vite plugin", () => {
  const outputs: ShellBuildOutput[] = [
    { fileName: "index.html", type: "asset", source: "<html>v1</html>" },
    { fileName: "assets/app-1.js", type: "chunk" },
    { fileName: "assets/app-1.js.map", type: "asset", source: "{}" },
    { fileName: "push-worker.js", type: "asset", source: "" },
  ];

  it("emits the worker with the files of the build, except maps and the excluded ones", async () => {
    const publicDir = mkdtempSync(join(tmpdir(), "ts-kit-offline-"));
    try {
      mkdirSync(join(publicDir, "icons"));
      writeFileSync(join(publicDir, "icons", "app.png"), "png");
      const built = await build(outputs, publicDir);

      expect(built.fileName).toBe("app-worker.js");
      expect(built.manifest).toEqual({
        version: expect.stringMatching(/^[0-9a-f]{12}$/),
        files: ["/", "/assets/app-1.js", "/icons/app.png"],
        immutable: "/assets/",
        bypass: ["/v1/"],
      });
      expect(built.source).toBe(`worker:${built.manifest?.version}`);
    } finally {
      rmSync(publicDir, { recursive: true, force: true });
    }
  });

  it("changes the version with the page only", async () => {
    const first = await build(outputs, "");
    const same = await build(outputs, "");
    const page = await build(
      outputs.map((output) =>
        output.fileName === "index.html" ? { ...output, source: "<html>v2</html>" } : output,
      ),
      "",
    );

    expect(same.manifest?.version).toBe(first.manifest?.version);
    expect(page.manifest?.version).not.toBe(first.manifest?.version);
  });
});

type Stores = Map<string, Map<string, string>>;

/** Runs the worker over in-memory caches; a precached file answers with its own path. */
function startWorker(
  initial: Record<string, Record<string, string>>,
  network: (request: Request) => Promise<Response> = async () => new Response("network"),
) {
  const stores: Stores = new Map(
    Object.entries(initial).map(([name, entries]) => [name, new Map(Object.entries(entries))]),
  );
  const listeners: Record<string, (event: never) => void> = {};
  const lookup = (entries: Map<string, string> | undefined, path: string) => {
    const body = entries?.get(path);
    return body === undefined ? undefined : new Response(body);
  };
  const state = { skipped: 0, claimed: 0 };
  const scope = {
    location: { origin: ORIGIN },
    caches: {
      open: async (name: string) => {
        const entries = stores.get(name) ?? new Map<string, string>();
        stores.set(name, entries);
        return {
          addAll: async (requests: Request[]) => {
            for (const request of requests) {
              const path = new URL(request.url).pathname;
              entries.set(path, path);
            }
          },
          match: async (path: string) => lookup(entries, path),
        };
      },
      keys: async () => [...stores.keys()],
      delete: async (name: string) => stores.delete(name),
      match: async (path: string) =>
        [...stores.values()].map((entries) => lookup(entries, path)).find(Boolean),
    },
    clients: {
      claim: async () => {
        state.claimed++;
      },
    },
    skipWaiting: async () => {
      state.skipped++;
    },
    fetch: network,
    addEventListener: (type: string, listener: (event: never) => void) => {
      listeners[type] = listener;
    },
  } as unknown as ShellWorkerScope;
  startShellWorker(MANIFEST, scope);

  return {
    stores,
    get skipped() {
      return state.skipped;
    },
    get claimed() {
      return state.claimed;
    },
    lifecycle: async (type: "install" | "activate") => {
      let work: Promise<unknown> = Promise.resolve();
      listeners[type]?.({
        waitUntil: (promise: Promise<unknown>) => {
          work = promise;
        },
      } as never);
      await work;
    },
    /** Response of the worker, or undefined when it leaves the request to the browser. */
    request: async (path: string, mode = "cors", origin = ORIGIN) => {
      let answer: Promise<Response> | undefined;
      listeners.fetch?.({
        request: { url: `${origin}${path}`, method: "GET", mode },
        respondWith: (response: Promise<Response>) => {
          answer = response;
        },
      } as never);
      return answer;
    },
  };
}

/** Runs the plugin over a fake build and returns the emitted worker with the manifest it was given. */
async function build(outputs: ShellBuildOutput[], publicDir: string) {
  const config = { publicDir, build: { assetsDir: "assets" } };
  let manifest: ShellManifest | undefined;
  const plugin = offlineShell({
    fileName: "app-worker.js",
    bypass: ["/v1/"],
    exclude: ["push-worker.js"],
    bundle: async (built, resolved) => {
      expect(resolved).toBe(config);
      manifest = built;
      return `worker:${built.version}`;
    },
  });
  plugin.configResolved(config);
  const emitted: { fileName: string; source: string }[] = [];
  await plugin.generateBundle.handler.call(
    { emitFile: (file) => String(emitted.push(file)) },
    {},
    Object.fromEntries(outputs.map((output) => [output.fileName, output])),
  );
  return { ...emitted[0], manifest };
}
