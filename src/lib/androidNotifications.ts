// ─────────────────────────────────────────────────────────────
//  Native Android Notifications Bridge (ZenkaiNotifications)
//  Routes episode reminders and test alerts to Android's native
//  NotificationManager with Android 13+ runtime permission support.
// ─────────────────────────────────────────────────────────────

export type NativeNotificationPermission = "granted" | "denied" | "default" | "unsupported";

export interface ZenkaiNotificationsPluginApi {
  checkPermission(): Promise<{ permission: NativeNotificationPermission }>;
  requestPermission(): Promise<{ permission: NativeNotificationPermission }>;
  showNotification(options: {
    title: string;
    body: string;
    tag?: string;
    id?: number;
  }): Promise<{ ok: boolean; id?: number }>;
}

interface CapacitorWindow {
  Capacitor?: {
    isNativePlatform?: () => boolean;
    getPlatform?: () => string;
    Plugins?: {
      ZenkaiNotifications?: ZenkaiNotificationsPluginApi;
    };
  };
}

export function getNativeNotificationsPlugin(): ZenkaiNotificationsPluginApi | null {
  if (typeof window === "undefined") return null;
  const cap = (window as unknown as CapacitorWindow).Capacitor;
  if (!cap) return null;
  const isAndroid =
    (typeof cap.getPlatform === "function" && cap.getPlatform() === "android") ||
    (typeof cap.isNativePlatform === "function" && cap.isNativePlatform());
  if (!isAndroid) return null;
  const plugin = cap.Plugins?.ZenkaiNotifications;
  return plugin && typeof plugin.showNotification === "function" ? plugin : null;
}

export function isNativeNotificationsAvailable(): boolean {
  return getNativeNotificationsPlugin() !== null;
}

function normalizePermission(value: unknown): NativeNotificationPermission {
  if (value === "granted" || value === "denied" || value === "default") return value;
  return "unsupported";
}

export async function getNativeNotificationPermission(): Promise<NativeNotificationPermission> {
  const plugin = getNativeNotificationsPlugin();
  if (!plugin) return "unsupported";
  try {
    const res = await plugin.checkPermission();
    return normalizePermission(res?.permission);
  } catch {
    return "default";
  }
}

export async function requestNativeNotificationPermission(): Promise<NativeNotificationPermission> {
  const plugin = getNativeNotificationsPlugin();
  if (!plugin) return "unsupported";
  try {
    const res = await plugin.requestPermission();
    return normalizePermission(res?.permission);
  } catch {
    return "denied";
  }
}

export async function showNativeNotification(options: {
  title: string;
  body: string;
  tag?: string;
  id?: number;
}): Promise<boolean> {
  const plugin = getNativeNotificationsPlugin();
  if (!plugin) return false;
  try {
    const res = await plugin.showNotification(options);
    return Boolean(res?.ok ?? true);
  } catch {
    return false;
  }
}
