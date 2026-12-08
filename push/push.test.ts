// @vitest-environment happy-dom

import { describe, expect, it, vi } from "vitest";
import {
  LAUNCH_PARAM,
  NOTIFICATION_DATA_KEY,
  OPEN_MESSAGE,
  PROBE_MESSAGE,
  PUSH_SCOPE,
} from "./internal.ts";
import { CodePushUnavailable, MemoryPushNotifier, pushData } from "./push.ts";
import { createPushNotifier as createWebPushNotifier, isPushSupported } from "./web.ts";
import { type PushWorkerScope, startPushWorker } from "./web-worker.ts";

type ReceiveListener = (notification: unknown) => void;
type ResponseListener = (response: unknown) => void;
type MessageListener = (message: unknown) => Promise<void>;

const TOKEN = "fcm-token";
const DATA = { event: "claim_resolved", ref_type: "claim", ref_id: "c1" };

const expo = vi.hoisted(() => ({
  status: { status: "undetermined", canAskAgain: true },
  requested: { status: "granted", canAskAgain: true },
  launch: null as unknown,
  receiveListener: undefined as ReceiveListener | undefined,
  responseListener: undefined as ResponseListener | undefined,
  handler: undefined as unknown,
  channels: [] as string[],
  registered: false,
  os: "ios",
  messageListener: undefined as MessageListener | undefined,
  scheduled: [] as unknown[],
  deletedTokens: 0,
}));

vi.mock("react-native", () => ({
  Platform: {
    get OS() {
      return expo.os;
    },
  },
}));

vi.mock("expo-notifications", () => ({
  AndroidImportance: { DEFAULT: 3 },
  setNotificationHandler: (handler: unknown) => {
    expo.handler = handler;
  },
  setNotificationChannelAsync: async (id: string) => {
    expo.channels.push(id);
    return null;
  },
  getPermissionsAsync: async () => expo.status,
  requestPermissionsAsync: async () => expo.requested,
  addNotificationReceivedListener: (listener: ReceiveListener) => {
    expo.receiveListener = listener;
    return { remove: () => (expo.receiveListener = undefined) };
  },
  addNotificationResponseReceivedListener: (listener: ResponseListener) => {
    expo.responseListener = listener;
    return { remove: () => (expo.responseListener = undefined) };
  },
  scheduleNotificationAsync: async (request: unknown) => {
    expo.scheduled.push(request);
    return "local-id";
  },
  getLastNotificationResponse: () => expo.launch,
  clearLastNotificationResponse: () => {
    expo.launch = null;
  },
}));

vi.mock("@react-native-firebase/messaging", () => ({
  getMessaging: () => ({}),
  isDeviceRegisteredForRemoteMessages: () => expo.registered,
  registerDeviceForRemoteMessages: async () => {
    expo.registered = true;
  },
  getToken: async () => TOKEN,
  deleteToken: async () => {
    expo.deletedTokens++;
  },
  onTokenRefresh: () => () => undefined,
  onMessage: (_messaging: unknown, listener: MessageListener) => {
    expo.messageListener = listener;
    return () => undefined;
  },
}));

const web = vi.hoisted(() => ({
  apps: [] as Array<{ name?: string; config: unknown }>,
  token: "web-token",
  issued: 0,
  deleted: 0,
  deleteFails: false,
  onMessage: undefined as ((message: unknown) => void) | undefined,
  workerSdk: 0,
}));

vi.mock("firebase/app", () => ({
  getApps: () => web.apps,
  initializeApp: (config: unknown, name?: string) => {
    const app = { name, config };
    web.apps.push(app);
    return app;
  },
}));
vi.mock("firebase/messaging", () => ({
  isSupported: async () => true,
  getMessaging: () => ({}),
  getToken: async () => {
    web.issued++;
    return web.token;
  },
  deleteToken: async () => {
    if (web.deleteFails) {
      throw new Error("offline");
    }
    web.deleted++;
  },
  onMessage: (_messaging: unknown, listener: (message: unknown) => void) => {
    web.onMessage = listener;
  },
}));
vi.mock("firebase/messaging/sw", () => ({
  getMessaging: () => {
    web.workerSdk++;
  },
}));

const WEB_OPTIONS = {
  projectId: "p",
  apiKey: "k",
  appId: "a",
  messagingSenderId: "s",
  vapidKey: "v",
  workerUrl: "/push-worker.js",
};

const { createPushNotifier } = await import("./expo.ts");

/** Notification as expo-notifications reports it: content data plus the push trigger of each platform. */
function notification(data: unknown, trigger: unknown = null) {
  return { request: { content: { data }, trigger } };
}

describe("push", () => {
  it("keeps only string values of a payload", () => {
    const tests = [
      { name: "object", raw: { ...DATA, count: 2, nested: {} }, want: DATA },
      { name: "null", raw: null, want: {} },
      { name: "string", raw: "x", want: {} },
    ];
    for (const test of tests) {
      expect(pushData(test.raw), test.name).toEqual(test.want);
    }
  });

  it("prompts MemoryPushNotifier once and notifies token, receive and open", async () => {
    const push = new MemoryPushNotifier({ answer: "denied", token: TOKEN });
    const seen: string[] = [];
    const stop = push.onOpen((data) => seen.push(`open:${data.event}`));
    push.onReceive((data) => seen.push(`receive:${data.event}`));
    push.onTokenChange((token) => seen.push(`token:${token}`));

    await expect(push.requestPermission()).resolves.toBe("denied");
    push.current = "granted";
    await expect(push.requestPermission()).resolves.toBe("granted");
    await expect(push.deviceToken()).resolves.toBe(TOKEN);
    push.receive(DATA);
    push.open(DATA);
    stop();
    push.open(DATA);
    push.rotateToken("t2");
    await push.deleteToken();

    expect(seen).toEqual(["receive:claim_resolved", "open:claim_resolved", "token:t2"]);
    expect(push.tokenDeletes).toBe(1);
    await expect(push.deviceToken()).resolves.not.toBe("t2");
  });

  it("maps native permission statuses", async () => {
    const push = createPushNotifier();
    const tests = [
      { status: "granted", want: "granted" },
      { status: "denied", want: "denied" },
      { status: "undetermined", want: "undetermined" },
    ] as const;
    for (const test of tests) {
      expo.status = { status: test.status, canAskAgain: true };
      await expect(push.permission(), test.status).resolves.toBe(test.want);
    }
  });

  it("creates the channel, prompts and reports the launch and later taps", async () => {
    expo.os = "ios";
    expo.channels = [];
    expo.status = { status: "undetermined", canAskAgain: true };
    expo.launch = {
      notification: notification(null, { type: "push", payload: { aps: {}, ...DATA } }),
    };
    const push = createPushNotifier();
    const opened: unknown[] = [];

    expect(expo.channels).toEqual(["default"]);
    expect(expo.handler).toBeDefined();
    await expect(push.requestPermission()).resolves.toBe("granted");
    await expect(push.deviceToken()).resolves.toBe(TOKEN);
    expect(expo.registered).toBe(true);
    const stop = push.onOpen((data) => opened.push(data));
    expo.responseListener?.({ notification: notification({ event: "x" }) });
    stop();
    await push.deleteToken();

    expect(opened).toEqual([DATA, { event: "x" }]);
    expect(expo.launch).toBeNull();
    expect(expo.responseListener).toBeUndefined();
    expect(expo.deletedTokens).toBe(1);
    expect(expo.messageListener).toBeUndefined();
  });

  it("reads the push data of each platform", () => {
    const push = createPushNotifier();
    const received: unknown[] = [];
    const stop = push.onReceive((data) => received.push(data));

    const tests = [
      {
        name: "ios payload root",
        raw: notification(null, { type: "push", payload: { aps: { alert: "x" }, ...DATA } }),
        want: DATA,
      },
      {
        name: "android remote message",
        raw: notification({}, { type: "push", remoteMessage: { data: DATA } }),
        want: DATA,
      },
      { name: "local notification", raw: notification(DATA, { channelId: "default" }), want: DATA },
      { name: "no data", raw: notification(null), want: {} },
    ];
    for (const test of tests) {
      received.length = 0;
      expo.receiveListener?.(test.raw);
      expect(received[0], test.name).toEqual(test.want);
    }
    stop();
  });

  it("shows android pushes received in the foreground as local notifications", async () => {
    expo.os = "android";
    expo.scheduled = [];
    createPushNotifier();

    await expo.messageListener?.({ notification: { title: "T", body: "B" }, data: DATA });
    await expo.messageListener?.({ data: DATA });

    expect(expo.scheduled).toEqual([
      {
        content: { title: "T", body: "B", data: DATA },
        trigger: { channelId: "default" },
      },
    ]);
  });

  it("runs without web push when the browser or the settings lack something", () => {
    vi.unstubAllGlobals();
    stubBrowser();
    expect(isPushSupported()).toBe(true);
    expect(createWebPushNotifier({ ...WEB_OPTIONS, vapidKey: "" })).toBeUndefined();
    vi.stubGlobal("navigator", {});
    expect(isPushSupported()).toBe(false);
    expect(createWebPushNotifier(WEB_OPTIONS)).toBeUndefined();
  });

  it("prompts from the web only on request and issues the token with the worker", async () => {
    const browser = stubBrowser();
    const push = createWebPushNotifier(WEB_OPTIONS);

    await expect(push?.permission()).resolves.toBe("undetermined");
    await expect(push?.deviceToken()).rejects.toMatchObject({ code: CodePushUnavailable });
    expect(browser.prompts).toBe(0);
    await expect(push?.requestPermission()).resolves.toBe("granted");
    await expect(push?.requestPermission()).resolves.toBe("granted");
    expect(browser.prompts).toBe(1);
    await expect(push?.deviceToken()).resolves.toBe("web-token");
    expect(browser.registered).toEqual([
      ["/push-worker.js?apiKey=k&projectId=p&appId=a&messagingSenderId=s", PUSH_SCOPE],
    ]);
  });

  it("notifies a rotated web token when the page comes back", async () => {
    web.token = "web-token";
    stubBrowser("granted");
    const push = createWebPushNotifier(WEB_OPTIONS);
    const tokens: string[] = [];
    await push?.deviceToken();
    const stop = push?.onTokenChange((token) => tokens.push(token));

    document.dispatchEvent(new Event("visibilitychange"));
    web.token = "rotated";
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.waitFor(() => expect(tokens).toEqual(["rotated"]));
    stop?.();
  });

  it("deletes the web token only where the worker was registered", async () => {
    const tests = [
      { name: "never registered", worker: false, fails: false, wantDeleted: 0, wantDropped: 0 },
      { name: "registered", worker: true, fails: false, wantDeleted: 1, wantDropped: 1 },
      { name: "provider unreachable", worker: true, fails: true, wantDeleted: 0, wantDropped: 1 },
    ];
    for (const test of tests) {
      const browser = stubBrowser("granted", test.worker);
      web.deleted = 0;
      web.deleteFails = test.fails;
      const result = createWebPushNotifier(WEB_OPTIONS)?.deleteToken();
      await (test.fails ? expect(result, test.name).rejects.toThrow() : result);
      expect(web.deleted, test.name).toBe(test.wantDeleted);
      expect(browser.unsubscribed, test.name).toBe(test.wantDropped);
    }
    web.deleteFails = false;
  });

  it("shows foreground web pushes and reports them and the taps", async () => {
    Object.assign(web, { onMessage: undefined });
    const browser = stubBrowser("granted", true);
    window.history.replaceState(
      null,
      "",
      `/?a=1&${LAUNCH_PARAM}=${encodeURIComponent(JSON.stringify(DATA))}`,
    );
    const push = createWebPushNotifier(WEB_OPTIONS);
    const seen: unknown[] = [];

    expect(window.location.search).toBe("?a=1");
    push?.onOpen((data) => seen.push({ open: data }));
    push?.onReceive((data) => seen.push({ receive: data }));
    await vi.waitFor(() => expect(web.onMessage).toBeDefined());
    web.onMessage?.({ messageId: "m1", notification: { title: "T", body: "B" }, data: DATA });
    browser.message({ type: OPEN_MESSAGE, data: { event: "x" } });
    browser.message({ type: "other" });

    expect(seen).toEqual([{ open: DATA }, { receive: DATA }, { open: { event: "x" } }]);
    await vi.waitFor(() =>
      expect(browser.shown).toEqual([
        ["T", { body: "B", tag: "m1", data: { [NOTIFICATION_DATA_KEY]: DATA } }],
      ]),
    );
  });

  it("opens the app from a notification tapped in the worker", async () => {
    const tests = [
      { name: "shown by the page", raw: { [NOTIFICATION_DATA_KEY]: DATA }, windows: 1 },
      { name: "shown by the SDK", raw: { FCM_MSG: { data: DATA } }, windows: 0 },
      { name: "someone else's", raw: { other: true }, windows: 0 },
    ];
    for (const test of tests) {
      const posted: unknown[] = [];
      const opened: string[] = [];
      let click: ((event: never) => void) | undefined;
      const client = workerWindow(posted, true);
      const scope: PushWorkerScope = {
        location: { search: "?apiKey=k&projectId=p&appId=a&messagingSenderId=s" },
        clients: {
          matchAll: async () => (test.windows ? [client] : []),
          openWindow: async (url) => opened.push(url),
        },
        addEventListener: (_type, listener) => {
          click = listener as (event: never) => void;
        },
      };
      web.workerSdk = 0;
      startPushWorker(scope);
      let work: Promise<unknown> = Promise.resolve();
      let stopped = false;
      click?.({
        notification: { data: test.raw, close: () => undefined },
        stopImmediatePropagation: () => {
          stopped = true;
        },
        waitUntil: (promise: Promise<unknown>) => {
          work = promise;
        },
      } as never);
      await work;

      expect(web.workerSdk, test.name).toBe(1);
      expect(stopped, test.name).toBe(test.name !== "someone else's");
      expect(posted, test.name).toEqual(test.windows ? [{ type: OPEN_MESSAGE, data: DATA }] : []);
      expect(
        opened.map((url) => new URL(url, "https://app.test").searchParams.get(LAUNCH_PARAM)),
        test.name,
      ).toEqual(test.name === "shown by the SDK" ? [JSON.stringify(DATA)] : []);
    }
  });

  it("never navigates a busy window: the push goes to a free one or to a new one", async () => {
    const tests = [
      { name: "busy focused, free other", windows: [false, true], wantPosted: [1], wantOpened: 0 },
      { name: "only busy", windows: [false], wantPosted: [], wantOpened: 1 },
      { name: "silent window", windows: [undefined], wantPosted: [], wantOpened: 1 },
    ];
    for (const test of tests) {
      const posted: unknown[][] = test.windows.map(() => []);
      const windows = test.windows.map((free, index) =>
        workerWindow(posted[index] as unknown[], free, index === 0),
      );
      let opened = 0;
      let click: ((event: never) => void) | undefined;
      startPushWorker({
        location: { search: "" },
        clients: {
          matchAll: async () => windows,
          openWindow: async () => opened++,
        },
        addEventListener: (_type, listener) => {
          click = listener as (event: never) => void;
        },
      });
      let work: Promise<unknown> = Promise.resolve();
      click?.({
        notification: { data: { [NOTIFICATION_DATA_KEY]: DATA }, close: () => undefined },
        stopImmediatePropagation: () => undefined,
        waitUntil: (promise: Promise<unknown>) => {
          work = promise;
        },
      } as never);
      await work;

      expect(
        posted.flatMap((messages, index) => (messages.length ? [index] : [])),
        test.name,
      ).toEqual(test.wantPosted);
      expect(opened, test.name).toBe(test.wantOpened);
    }
  });

  it("answers the probe with whether this tab may navigate", () => {
    const tests = [
      { name: "default", canOpen: undefined, want: true },
      { name: "busy", canOpen: () => false, want: false },
    ];
    for (const test of tests) {
      const browser = stubBrowser("granted");
      const answers: unknown[] = [];
      const push = createWebPushNotifier({ ...WEB_OPTIONS, canOpen: test.canOpen });
      const stop = push?.onOpen(() => undefined);

      browser.message({ type: PROBE_MESSAGE }, [
        { postMessage: (answer: unknown) => answers.push(answer) },
      ]);

      expect(answers, test.name).toEqual([test.want]);
      stop?.();
    }
  });
});

/** Window of the app as the worker sees it; it answers the probe with `free`, or not at all when undefined. */
function workerWindow(posted: unknown[], free: boolean | undefined, focused = false) {
  return {
    focused,
    visibilityState: "hidden",
    focus: async () => undefined,
    postMessage: (message: { type: string }, transfer?: Transferable[]) => {
      if (message.type !== PROBE_MESSAGE) {
        posted.push(message);
      } else if (free !== undefined) {
        (transfer?.[0] as MessagePort | undefined)?.postMessage(free);
      }
    },
  };
}

/** Browser APIs of web push; the prompt grants the permission. */
function stubBrowser(permission: NotificationPermission = "default", hasWorker = false) {
  const listeners = new Set<(event: unknown) => void>();
  const browser = {
    prompts: 0,
    unsubscribed: 0,
    registered: [] as unknown[],
    shown: [] as unknown[],
    message: (data: unknown, ports: unknown[] = []) => {
      for (const listener of listeners) {
        listener({ data, ports });
      }
    },
  };
  const notification = {
    permission,
    requestPermission: async () => {
      browser.prompts++;
      notification.permission = "granted";
      return notification.permission;
    },
  };
  const registration = {
    active: { scriptURL: new URL("/push-worker.js?x=1", window.location.href).href },
    showNotification: async (...args: unknown[]) => {
      browser.shown.push(args);
    },
    pushManager: {
      getSubscription: async () => ({
        unsubscribe: async () => {
          browser.unsubscribed++;
        },
      }),
    },
  };
  vi.stubGlobal("Notification", notification);
  vi.stubGlobal("PushManager", {});
  vi.stubGlobal("indexedDB", {});
  vi.stubGlobal("navigator", {
    serviceWorker: {
      register: async (url: string, options: { scope: string }) => {
        browser.registered.push([url, options.scope]);
        return registration;
      },
      getRegistration: async () => (hasWorker ? registration : undefined),
      addEventListener: (_type: string, listener: (event: unknown) => void) =>
        listeners.add(listener),
      removeEventListener: (_type: string, listener: (event: unknown) => void) =>
        listeners.delete(listener),
    },
  });
  return browser;
}
