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

/** Android channel of the pushes without their own channel. */
export const DEFAULT_CHANNEL_ID = "default";

export function toPermission(
  status: Pick<NotificationPermissionsStatus, "status">,
): PushPermission {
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
 * Data of a notification on both platforms. For remote pushes expo-notifications fills `content.data` only from
 * the Expo service format (`body` key on iOS), while FCM puts the data at the root of the iOS payload and in the
 * Android remote message; local notifications keep it in `content.data`.
 */
export function notificationData(notification: Pick<Notification, "request">): PushData {
  const { content, trigger } = notification.request;
  const remote = trigger && "type" in trigger && trigger.type === "push" ? trigger : undefined;
  return {
    ...pushData(remote?.payload),
    ...pushData(remote?.remoteMessage?.data),
    ...pushData(content.data),
  };
}

/** FCM registration token on both platforms (iOS maps its APNs token through Firebase). */
async function fcmToken(): Promise<string> {
  const messaging = getMessaging();
  if (!isDeviceRegisteredForRemoteMessages(messaging)) {
    await registerDeviceForRemoteMessages(messaging);
  }
  return getToken(messaging);
}

/**
 * On Android the messaging service of @react-native-firebase takes the FCM messages before the one of
 * expo-notifications, so a push received in the foreground is shown again as a local notification: it goes
 * through the expo handler (banner, received and tapped listeners) like any other.
 */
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
 * Expo PushNotifier: the FCM token comes from @react-native-firebase/messaging; expo-notifications shows pushes in
 * the foreground, creates the default Android channel, asks the permission and reports taps, including the one
 * that launched the app.
 */
export function createExpoPushNotifier(options: { channelName?: string } = {}): PushNotifier {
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
    deviceToken: fcmToken,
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
