import { describe, expect, it, vi } from "vitest";
import { MemoryPushNotifier, pushData } from "./push.ts";

type ResponseListener = (response: unknown) => void;
type MessageListener = (message: unknown) => Promise<void>;

const TOKEN = "fcm-token";
const DATA = { event: "claim_resolved", ref_type: "claim", ref_id: "c1" };

const expo = vi.hoisted(() => ({
  status: { status: "undetermined", canAskAgain: true },
  requested: { status: "granted", canAskAgain: true },
  launch: null as unknown,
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
  addNotificationReceivedListener: () => ({ remove: () => undefined }),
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

const { createExpoPushNotifier, DEFAULT_CHANNEL_ID, notificationData, toPermission } = await import(
  "./expo.ts"
);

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

  it("maps expo permission statuses", () => {
    const tests = [
      { status: "granted", want: "granted" },
      { status: "denied", want: "denied" },
      { status: "undetermined", want: "undetermined" },
    ] as const;
    for (const test of tests) {
      expect(toPermission(test), test.status).toBe(test.want);
    }
  });

  it("creates the channel, prompts and reports the launch and later taps", async () => {
    expo.os = "ios";
    expo.launch = {
      notification: notification(null, { type: "push", payload: { aps: {}, ...DATA } }),
    };
    const push = createExpoPushNotifier();
    const opened: unknown[] = [];

    expect(expo.channels).toEqual([DEFAULT_CHANNEL_ID]);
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
    const tests = [
      {
        name: "ios fcm payload root",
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
      expect(notificationData(test.raw as never), test.name).toEqual(test.want);
    }
  });

  it("shows android pushes received in the foreground as local notifications", async () => {
    expo.os = "android";
    expo.scheduled = [];
    createExpoPushNotifier();

    await expo.messageListener?.({ notification: { title: "T", body: "B" }, data: DATA });
    await expo.messageListener?.({ data: DATA });

    expect(expo.scheduled).toEqual([
      {
        content: { title: "T", body: "B", data: DATA },
        trigger: { channelId: DEFAULT_CHANNEL_ID },
      },
    ]);
  });
});
