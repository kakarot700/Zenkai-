import type { SupabaseClient } from "@supabase/supabase-js";
import { Capacitor } from "@capacitor/core";
import { resolveAuthRedirectUrl } from "@/lib/authRedirect";

const url =
  typeof import.meta.env !== "undefined"
    ? import.meta.env.VITE_SUPABASE_URL?.trim()
    : undefined;
const publishableKey =
  typeof import.meta.env !== "undefined"
    ? import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY?.trim()
    : undefined;

export const isSupabaseConfigured = Boolean(url && publishableKey);

let supabaseClientPromise: Promise<SupabaseClient | null> | null = null;

/**
 * Lazily loads `@supabase/supabase-js` only when deployment credentials are
 * configured, keeping the SDK out of the synchronous entry chunk.
 */
export function getSupabaseClient(): Promise<SupabaseClient | null> {
  if (!url || !publishableKey) {
    return Promise.resolve(null);
  }
  if (!supabaseClientPromise) {
    supabaseClientPromise = import("@supabase/supabase-js")
      .then(({ createClient }) =>
        createClient(url, publishableKey, {
          auth: {
            autoRefreshToken: true,
            persistSession: true,
            detectSessionInUrl: !Capacitor.isNativePlatform(),
            flowType: "pkce",
          },
        })
      )
      .catch((error) => {
        supabaseClientPromise = null;
        throw error;
      });
  }
  return supabaseClientPromise;
}
export const authRedirectUrl = (
  (typeof import.meta.env !== "undefined"
    ? import.meta.env.VITE_SUPABASE_REDIRECT_URL?.trim()
    : undefined) ||
  "https://zenkai.devs.surf"
).replace(/\/$/, "");

/** Web OAuth returns to the site; Android OAuth returns through Zenkai's deep link. */
export const getAuthRedirectUrl = (intent?: "recovery"): string =>
  resolveAuthRedirectUrl(Capacitor.isNativePlatform(), authRedirectUrl, intent);