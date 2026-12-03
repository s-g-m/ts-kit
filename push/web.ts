import { getApps, initializeApp } from "firebase/app";
import {
  deleteToken,
  getMessaging,
  getToken,
  isSupported,
  type MessagePayload,
  type Messaging,
  onMessage,
} from "firebase/messaging";
import { newError } from "../base/errs/errs.ts";
import {
  FIREBASE_KEYS,
  LAUNCH_PARAM,
  NOTIFICATION_DATA_KEY,
  OPEN_MESSAGE,
  PROBE_MESSAGE,
  PUSH_SCOPE,
} from "./internal.ts";
import {
  CodePushUnavailable,
  type PushData,
  type PushNotifier,
  type PushPermission,
  pushData,
} from "./push.ts";

/** Named app so it never clashes with the default app of the auth adapter. */
const APP_NAME = "ts-kit-push";

export interface PushNotifierOptions {
  projectId: string;
  apiKey: string;
  appId: string;
  messagingSenderId: string;
  /** Public key of the Web Push certificate of the Firebase project. */
  vapidKey: string;
  /** Same-origin URL of the script that calls `startPushWorker`, served from the root of the origin. */
  workerUrl: string;
  /**
   * Whether a tapped push may navigate this tab; false keeps it untouched and the push opens in another
   * one. Asked at the moment of the tap.
   */
  canOpen?(): boolean;
}

/** Waits for the worker of this registration; `serviceWorker.ready` is about the one controlling the page. */
async function whenActive(
  registration: ServiceWorkerRegistration,
): Promise<ServiceWorkerRegistration> {
  const worker = registration.installing ?? registration.waiting;
  if (registration.active || !worker) {
    return registration;
  }
  await new Promise<void>((resolve, reject) => {
    worker.addEventListener("statechange", () => {
      if (worker.state === "activated") {
        resolve();
      } else if (worker.state === "redundant") {
        reject(newError(CodePushUnavailable, "the push worker could not be installed").warn());
      }
    });
  });
  return registration;
}

/** Whether this browser context has every API web push needs. */
export function isPushSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    window.isSecureContext !== false &&
    "Notification" in window &&
    "PushManager" in window &&
    "indexedDB" in window &&
    "serviceWorker" in navigator
  );
}

function permission(): PushPermission {
  return Notification.permission === "default" ? "undetermined" : Notification.permission;
}

/** Reads and removes the tapped push a new window was opened with. */
function takeLaunchData(): PushData | undefined {
  const url = new URL(window.location.href);
  const raw = url.searchParams.get(LAUNCH_PARAM);
  if (raw === null) {
    return undefined;
  }
  url.searchParams.delete(LAUNCH_PARAM);
  window.history.replaceState(window.history.state, "", url);
  try {
    return pushData(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

async function openMessaging(options: PushNotifierOptions): Promise<Messaging> {
  if (!(await isSupported())) {
    throw newError(CodePushUnavailable, "web push is not supported by this browser").warn();
  }
  const { apiKey, projectId, appId, messagingSenderId } = options;
  const app =
    getApps().find((existing) => existing.name === APP_NAME) ??
    initializeApp({ apiKey, projectId, appId, messagingSenderId }, APP_NAME);
  return getMessaging(app);
}

async function registerWorker(options: PushNotifierOptions): Promise<ServiceWorkerRegistration> {
  const config = new URLSearchParams(FIREBASE_KEYS.map((key) => [key, options[key]]));
  return whenActive(
    await navigator.serviceWorker.register(`${options.workerUrl}?${config}`, { scope: PUSH_SCOPE }),
  );
}

/** Registration of the push worker, if this browser ever registered it. */
async function currentRegistration(
  options: PushNotifierOptions,
): Promise<ServiceWorkerRegistration | undefined> {
  const registration = await navigator.serviceWorker.getRegistration(PUSH_SCOPE);
  const worker = registration?.active ?? registration?.waiting ?? registration?.installing;
  const path = (url: string) => new URL(url, window.location.href).pathname;
  return worker && path(worker.scriptURL) === path(options.workerUrl) ? registration : undefined;
}

/** The provider hands foreground pushes to the page without showing them; show them like the mobile apps. */
async function presentForeground(
  options: PushNotifierOptions,
  message: MessagePayload,
): Promise<void> {
  const { title, body } = message.notification ?? {};
  if ((!title && !body) || permission() !== "granted") {
    return;
  }
  // Shown by the push registration, so its worker gets the tap.
  const registration = await currentRegistration(options);
  await registration?.showNotification(title ?? "", {
    body,
    // Every open tab gets the push: the same tag keeps a single notification.
    tag: message.messageId,
    data: { [NOTIFICATION_DATA_KEY]: pushData(message.data) },
  });
}

/**
 * Browser PushNotifier over Firebase Cloud Messaging. Returns undefined when the browser cannot receive web
 * push or a setting is missing, so the application runs without push. Create it before the router reads the
 * URL: it takes the tapped push that opened the window. `requestPermission` must run from a user gesture.
 */
export function createPushNotifier(options: PushNotifierOptions): PushNotifier | undefined {
  const { canOpen, ...settings } = options;
  if (!isPushSupported() || Object.values(settings).some((value) => !value)) {
    return undefined;
  }
  let launch = takeLaunchData();
  let token: string | undefined;
  let connection: Promise<Messaging> | undefined;
  const receiveListeners = new Set<(data: PushData) => void>();

  const receive = (message: MessagePayload) => {
    const data = pushData(message.data);
    for (const listener of receiveListeners) {
      listener(data);
    }
    // A push that cannot be shown must not break the app.
    void presentForeground(options, message).catch(() => undefined);
  };

  const connect = (): Promise<Messaging> => {
    if (!connection) {
      connection = openMessaging(options).then((messaging) => {
        onMessage(messaging, receive);
        return messaging;
      });
      // A failure is retried by the next call.
      connection.catch(() => {
        connection = undefined;
      });
    }
    return connection;
  };

  const issueToken = async (registration: ServiceWorkerRegistration) =>
    getToken(await connect(), {
      vapidKey: options.vapidKey,
      serviceWorkerRegistration: registration,
    });

  const deviceToken = async () => {
    // The SDK would prompt by itself, outside a user gesture.
    if (permission() !== "granted") {
      throw newError(CodePushUnavailable, "notification permission is not granted").warn();
    }
    token = await issueToken(await registerWorker(options));
    return token;
  };

  return {
    permission: async () => permission(),
    requestPermission: async () => {
      // No await before the prompt: browsers only show it within the user gesture.
      if (Notification.permission === "default") {
        await Notification.requestPermission();
      }
      return permission();
    },
    deviceToken,
    deleteToken: async () => {
      token = undefined;
      const registration = await currentRegistration(options);
      if (!registration) {
        return;
      }
      try {
        if (permission() === "granted") {
          // The SDK only deletes the token of a worker it has already been given.
          await issueToken(registration);
          await deleteToken(await connect());
        }
      } finally {
        // Dropping the subscription stops delivery even when the provider could not be reached.
        const subscription = await registration.pushManager.getSubscription();
        await subscription?.unsubscribe();
      }
    },
    onTokenChange: (listener) => {
      // The web SDK has no rotation event: ask again whenever the page comes back.
      const check = async () => {
        const previous = token;
        if (document.visibilityState !== "visible" || !previous || permission() !== "granted") {
          return;
        }
        const next = await issueToken(await registerWorker(options));
        // Skip when the token was deleted or replaced meanwhile.
        if (token === previous && next !== previous) {
          token = next;
          listener(next);
        }
      };
      const onVisible = () => void check().catch(() => undefined);
      document.addEventListener("visibilitychange", onVisible);
      return () => document.removeEventListener("visibilitychange", onVisible);
    },
    onReceive: (listener) => {
      receiveListeners.add(listener);
      void connect().catch(() => undefined);
      return () => {
        receiveListeners.delete(listener);
      };
    },
    onOpen: (listener) => {
      const handle = (event: MessageEvent) => {
        if (event.data?.type === PROBE_MESSAGE) {
          event.ports[0]?.postMessage(canOpen?.() ?? true);
        } else if (event.data?.type === OPEN_MESSAGE) {
          listener(pushData(event.data.data));
        }
      };
      navigator.serviceWorker.addEventListener("message", handle);
      navigator.serviceWorker.startMessages?.();
      if (launch) {
        const data = launch;
        launch = undefined;
        listener(data);
      }
      return () => navigator.serviceWorker.removeEventListener("message", handle);
    },
  };
}
