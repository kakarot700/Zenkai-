import { createClient } from "@supabase/supabase-js";

const url = import.meta.env.VITE_SUPABASE_URL?.trim();
const publishableKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY?.trim();

/** A null client keeps local browsing functional before deployment is configured. */
export const supabase =
  url && publishableKey
    ? createClient(url, publishableKey, {
        auth: {
          autoRefreshToken: true,
          persistSession: true,
          detectSessionInUrl: true,
        },
      })
    : null;

export const isSupabaseConfigured = Boolean(supabase);

export const authRedirectUrl = (
  import.meta.env.VITE_SUPABASE_REDIRECT_URL?.trim() ||
  "https://zenkai-roan.vercel.app"
).replace(/\\/$/, "");
