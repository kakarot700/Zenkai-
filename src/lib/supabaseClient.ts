import { createClient } from "@supabase/supabase-js";

const projectUrl = import.meta.env.VITE_SUPABASE_URL?.trim();
const publishableKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY?.trim();

/**
 * Public client only. The publishable key is designed for browser/native clients;
 * database safety is enforced by RLS. Never place a service-role or secret key here.
 */
export const supabase =
  projectUrl && publishableKey
    ? createClient(projectUrl, publishableKey, {
        auth: {
          persistSession: true,
          autoRefreshToken: true,
          detectSessionInUrl: true,
          flowType: "pkce",
        },
      })
    : null;

export const authRedirectUrl = (
  import.meta.env.VITE_SUPABASE_REDIRECT_URL?.trim() ||
  (typeof window !== "undefined" ? window.location.origin : "https://zenkai-roan.vercel.app")
).replace(/\/$/, "");