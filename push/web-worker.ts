import { initializeApp } from "firebase/app";
import { getMessaging } from "firebase/messaging/sw";
import {
  FIREBASE_KEYS,
  LAUNCH_PARAM,
  NOTIFICATION_DATA_KEY,
  OPEN_MESSAGE,
  PROBE_MESSAGE,
} from "./internal.ts";
import { type PushData, pushData } from "./push.ts";

/** Subset of the service worker globals used here; the DOM and WebWorker type libraries cannot be mixed. */
export interface PushWorkerScope {
  location: { search: string };
  clients: {
    matchAll(options: { type: "window"; includeUncontrolled: boolean }): Promise<WorkerWindow[]>;
    openWindow(url: string): Promise<unknown>;
  };
  addEventListener(type: "notificationclick", listener: (event: ClickEvent) => void): void;
}

interface WorkerWindow {
  focused: boolean;
  visibilityState: string;
  focus(): Promise<unknown>;
  postMessage(message: unknown, transfer?: Transferable[]): void;
}

interface ClickEvent {
  notification: { data?: unknown; close(): void };
  stopImmediatePropagation(): void;
  waitUntil(promise: Promise<unknown>): void;
}

/** Data of a push notification: shown by the page (foreground) or by the provider SDK (background). */
function clickedData(raw: unknown): PushData | undefined {
  const data = raw as
    | { [NOTIFICATION_DATA_KEY]?: unknown; FCM_MSG?: { data?: unknown } }
    | null
    | undefined;
  if (data?.[NOTIFICATION_DATA_KEY]) {
    return pushData(data[NOTIFICATION_DATA_KEY]);
  }
  return data?.FCM_MSG ? pushData(data.FCM_MSG.data) : undefined;
}

/** A window that does not answer in this time (loading, frozen, another page) is left alone. */
const PROBE_TIMEOUT_MS = 500;

function mayNavigate(client: WorkerWindow): Promise<boolean> {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const settle = (answer: boolean) => {
      clearTimeout(timer);
      channel.port1.close();
      resolve(answer);
    };
    const timer = setTimeout(() => settle(false), PROBE_TIMEOUT_MS);
    channel.port1.onmessage = (event) => settle(event.data === true);
    client.postMessage({ type: PROBE_MESSAGE }, [channel.port2]);
  });
}

/** Focused first, then visible, then the rest. */
function preference(client: WorkerWindow): number {
  if (client.focused) {
    return 0;
  }
  return client.visibilityState === "visible" ? 1 : 2;
}

/** Hands the tapped push to an open window that may navigate, or opens the app in a new one with it. */
async function openApp(scope: PushWorkerScope, data: PushData): Promise<void> {
  const windows = await scope.clients.matchAll({ type: "window", includeUncontrolled: true });
  const ordered = [...windows].sort((a, b) => preference(a) - preference(b));
  // Asked all at once: opening a window is only allowed shortly after the tap.
  const free = await Promise.all(ordered.map(mayNavigate));
  const target = ordered.find((_client, index) => free[index]);
  if (target) {
    target.postMessage({ type: OPEN_MESSAGE, data });
    await target.focus().catch(() => undefined);
    return;
  }
  const query = new URLSearchParams({ [LAUNCH_PARAM]: JSON.stringify(data) });
  await scope.clients.openWindow(`/?${query}`);
}

/**
 * Body of the push service worker of `createPushNotifier`: shows pushes received in the background (done by
 * the provider SDK) and opens the app when one is tapped. Call it at the top level of the worker script.
 */
export function startPushWorker(scope: PushWorkerScope = self as unknown as PushWorkerScope): void {
  // Registered before the SDK, whose own click handler would otherwise take the event.
  scope.addEventListener("notificationclick", (event) => {
    const data = clickedData(event.notification.data);
    if (!data) {
      return;
    }
    event.stopImmediatePropagation();
    event.notification.close();
    event.waitUntil(openApp(scope, data));
  });
  const params = new URLSearchParams(scope.location.search);
  const config = Object.fromEntries(FIREBASE_KEYS.map((key) => [key, params.get(key) ?? ""]));
  getMessaging(initializeApp(config));
}
