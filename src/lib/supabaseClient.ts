import { createClient } from "@supabase/supabase-js";
import { Capacitor } from "@capacitor/core";
import { resolveAuthRedirectUrl } from "@/lib/authRedirect";

const url = import.meta.env.VITE_SUPABASE_URL?.trim();
const publishableKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY?.trim();

/** A null client keeps local browsing functional before deployment is configured. */
export const supabase =
  url && publishableKey
    ? createClient(url, publishableKey, {
        auth: {
          autoRefreshToken: true,
          persistSession: true,
          detectSessionInUrl: !Capacitor.isNativePlatform(),
          flowType: "pkce",
        },
      })
    : null;

export const isSupabaseConfigured = Boolean(supabase);
const webAuthOrigin = (
  import.meta.env.VITE_SUPABASE_REDIRECT_URL?.trim() ||
  (typeof window !== "undefined" ? window.location.origin : "https://zenkai.devs.surf")
).replace(/\/$/, "");

/** Web uses the canonical site; the Android app returns via its registered deep link. */
export const getAuthRedirectUrl = (): string =>
  resolveAuthRedirectUrl(Capacitor.isNativePlatform(), webAuthOrigin);