import {
  deleteToken,
  getMessaging,
  getToken,
  isDeviceRegisteredForRemoteMessages,
  onMessage,
  onTokenRefresh,
  type RemoteMessage,
  registerDeviceForRemoteMessages,
} from "@react-native-firebase/messaging";
import {
  AndroidImportance,
  addNotificationReceivedListener,
  addNotificationResponseReceivedListener,
  clearLastNotificationResponse,
  getLastNotificationResponse,
  getPermissionsAsync,
  type Notification,
  type NotificationPermissionsStatus,
  requestPermissionsAsync,
  scheduleNotificationAsync,
  setNotificationChannelAsync,
  setNotificationHandler,
} from "expo-notifications";
import { Platform } from "react-native";
import { type PushData, type PushNotifier, type PushPermission, pushData } from "./push.ts";

const DEFAULT_CHANNEL_ID = "default";

export interface PushNotifierOptions {
  channelName?: string;
}

function toPermission(status: Pick<NotificationPermissionsStatus, "status">): PushPermission {
  switch (status.status) {
    case "granted":
      return "granted";
    case "denied":
      return "denied";
    default:
      return "undetermined";
  }
}

/**
 * Extracts normalized data from a notification across platforms and delivery modes.
 */
function notificationData(notification: Pick<Notification, "request">): PushData {
  const { content, trigger } = notification.request;
  const remote = trigger && "type" in trigger && trigger.type === "push" ? trigger : undefined;
  return {
    ...pushData(remote?.payload),
    ...pushData(remote?.remoteMessage?.data),
    ...pushData(content.data),
  };
}

async function deviceToken(): Promise<string> {
  const messaging = getMessaging();
  if (!isDeviceRegisteredForRemoteMessages(messaging)) {
    await registerDeviceForRemoteMessages(messaging);
  }
  return getToken(messaging);
}

async function presentForeground(message: RemoteMessage): Promise<void> {
  const { title, body } = message.notification ?? {};
  if (!title && !body) {
    return;
  }
  await scheduleNotificationAsync({
    content: { title: title ?? null, body: body ?? null, data: pushData(message.data) },
    trigger: { channelId: message.notification?.android?.channelId ?? DEFAULT_CHANNEL_ID },
  });
}

/**
 * Native PushNotifier: handles permissions, device push token lifecycle, foreground presentation,
 * default Android channel setup, and notification receive/open events.
 */
export function createPushNotifier(options: PushNotifierOptions = {}): PushNotifier {
  setNotificationHandler({
    handleNotification: async () => ({
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: true,
      shouldSetBadge: false,
    }),
  });
  if (Platform.OS === "android") {
    // A push that cannot be shown must not break the app.
    onMessage(getMessaging(), (message) => presentForeground(message).catch(() => undefined));
  }
  // A no-op on iOS; channel failures must not block the app.
  void setNotificationChannelAsync(DEFAULT_CHANNEL_ID, {
    name: options.channelName ?? "Notificaciones",
    importance: AndroidImportance.DEFAULT,
  }).catch(() => undefined);
  return {
    permission: async () => toPermission(await getPermissionsAsync()),
    requestPermission: async () => {
      const current = await getPermissionsAsync();
      if (toPermission(current) !== "undetermined" || !current.canAskAgain) {
        return toPermission(current);
      }
      return toPermission(await requestPermissionsAsync());
    },
    deviceToken,
    deleteToken: () => deleteToken(getMessaging()),
    onTokenChange: (listener) => onTokenRefresh(getMessaging(), listener),
    onReceive: (listener) => {
      const subscription = addNotificationReceivedListener((notification) =>
        listener(notificationData(notification)),
      );
      return () => subscription.remove();
    },
    onOpen: (listener) => {
      const launch = getLastNotificationResponse();
      if (launch) {
        clearLastNotificationResponse();
        listener(notificationData(launch.notification));
      }
      const subscription = addNotificationResponseReceivedListener((response) =>
        listener(notificationData(response.notification)),
      );
      return () => subscription.remove();
    },
  };
}
