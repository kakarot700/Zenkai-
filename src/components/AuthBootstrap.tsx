import { useEffect } from "react";
import { App } from "@capacitor/app";
import { Browser } from "@capacitor/browser";
import { Capacitor } from "@capacitor/core";
import { supabase } from "@/lib/supabaseClient";
import useAuthStore from "@/hooks/useAuthStore";

async function acceptNativeAuthUrl(url: string): Promise<void> {
  if (!supabase || !url.startsWith("zenkai://login-callback")) return;
  const callback = new URL(url);
  const errorDescription = callback.searchParams.get("error_description");
  if (errorDescription) {
    useAuthStore.getState().setAuthError(errorDescription);
    return;
  }
  const code = callback.searchParams.get("code");
  if (!code) return;
  try {
    await Browser.close();
  } catch {
    // The browser may already have been dismissed by Android.
  }
  const { data, error } = await supabase.auth.exchangeCodeForSession(code);
  if (error) {
    useAuthStore.getState().setAuthError(error.message);
    return;
  }
  useAuthStore.getState().setSession(data.session);
}

export default function AuthBootstrap() {
  useEffect(() => {
    if (!supabase) {
      useAuthStore.getState().setLoading(false);
      return;
    }

    let active = true;
    const { data: listener } = supabase.auth.onAuthStateChange((event, session) => {
      if (!active) return;
      useAuthStore.getState().setSession(session);
      if (event === "PASSWORD_RECOVERY") {
        useAuthStore.getState().setRecoveryMode(true);
        if (typeof window !== "undefined") window.location.hash = "/account";
      }
    });

    void supabase.auth.getSession().then(({ data, error }) => {
      if (!active) return;
      if (error) {
        useAuthStore.getState().setSession(null);
        return;
      }
      useAuthStore.getState().setSession(data.session);
    });

    let appUrlListener: { remove: () => Promise<void> } | undefined;
    if (Capacitor.isNativePlatform()) {
      void App.addListener("appUrlOpen", ({ url }) => {
        void acceptNativeAuthUrl(url);
      }).then((handle) => {
        if (active) appUrlListener = handle;
        else void handle.remove();
      });
      void App.getLaunchUrl().then((launch) => {
        if (active && launch?.url) return acceptNativeAuthUrl(launch.url);
        return undefined;
      });
    }

    return () => {
      active = false;
      listener.subscription.unsubscribe();
      if (appUrlListener) void appUrlListener.remove();
    };
  }, []);

  return null;
}