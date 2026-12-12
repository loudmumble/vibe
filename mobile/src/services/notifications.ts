/**
 * notifications — fleet/kill alerts via expo-notifications. registerForPush() requests
 * permission and (when an EAS project is configured) returns a push token for server-sent
 * alerts; notify() raises a local alert (used for kill-switch / fleet events). Fails soft:
 * if notifications/permissions are unavailable, calls no-op rather than throw.
 */
import * as Notifications from 'expo-notifications';

Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowBanner: true,
    shouldShowList: true,
    shouldPlaySound: true,
    shouldSetBadge: false,
  }),
});

function isPermissionGranted(res: unknown): boolean {
  const perm = res as { status?: string; granted?: boolean } | null | undefined;
  return perm?.status === 'granted' || perm?.granted === true;
}

/** Request permission and return a push token (null if denied or no EAS project). */
export async function registerForPush(): Promise<string | null> {
  try {
    const current = await Notifications.getPermissionsAsync();
    let granted = isPermissionGranted(current);
    if (!granted) {
      const req = await Notifications.requestPermissionsAsync();
      granted = isPermissionGranted(req);
    }
    if (!granted) return null;
    try {
      const token = await Notifications.getExpoPushTokenAsync();
      return token.data;
    } catch {
      return null; // EAS projectId may be absent in a bare dev build
    }
  } catch {
    return null;
  }
}

/** Raise a local notification (fleet/kill alert). No-op if unavailable. */
export async function notify(title: string, body: string): Promise<void> {
  try {
    await Notifications.scheduleNotificationAsync({ content: { title, body }, trigger: null });
  } catch {
    // notifications unavailable — ignore
  }
}
