/** Contract shared by the web adapter and its service worker. */

/**
 * Scope of the push worker. It controls no page, so it can live beside another worker of the origin (an
 * app-shell cache) without replacing it.
 */
export const PUSH_SCOPE = "/ts-kit-push/";
/** Message the worker sends to ask a window whether it may navigate; answered through its port. */
export const PROBE_MESSAGE = "ts-kit:push-probe";
/** Message the worker posts to an open window when a notification is tapped. */
export const OPEN_MESSAGE = "ts-kit:push-open";
/** Query parameter carrying the tapped push into a window the worker opens. */
export const LAUNCH_PARAM = "ts_kit_push";
/** Key of the push data in the notifications the page shows in the foreground. */
export const NOTIFICATION_DATA_KEY = "tsKitPush";
/** Public Firebase settings the page hands to the worker in its script URL. */
export const FIREBASE_KEYS = ["apiKey", "projectId", "appId", "messagingSenderId"] as const;
