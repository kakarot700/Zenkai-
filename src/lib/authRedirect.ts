export const NATIVE_AUTH_REDIRECT = "zenkai://login-callback/";

export type AuthRedirectIntent = "recovery";

export function resolveAuthRedirectUrl(
  isNative: boolean,
  webOrigin: string,
  intent?: AuthRedirectIntent,
): string {
  if (!isNative) return webOrigin.replace(/\/$/, "");
  return intent === "recovery"
    ? `${NATIVE_AUTH_REDIRECT}?flow=recovery`
    : NATIVE_AUTH_REDIRECT;
}

export function isPasswordRecoveryRedirect(url: string): boolean {
  try {
    const callback = new URL(url);
    return (callback.protocol === "zenkai:")
      && callback.hostname === "login-callback"
      && callback.searchParams.get("flow") === "recovery";
  } catch {
    return false;
  }
}
