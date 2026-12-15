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
export const authRedirectUrl = (
  import.meta.env.VITE_SUPABASE_REDIRECT_URL?.trim() ||
  "https://zenkai.devs.surf"
).replace(/\/$/, "");

/** Web OAuth returns to the site; Android OAuth returns through Zenkai's deep link. */
export const getAuthRedirectUrl = (intent?: "recovery"): string =>
  resolveAuthRedirectUrl(Capacitor.isNativePlatform(), authRedirectUrl, intent);