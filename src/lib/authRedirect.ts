export const NATIVE_AUTH_REDIRECT = "zenkai://login-callback/";

export function resolveAuthRedirectUrl(isNative: boolean, webOrigin: string): string {
  return isNative ? NATIVE_AUTH_REDIRECT : webOrigin.replace(/\/$/, "");
}