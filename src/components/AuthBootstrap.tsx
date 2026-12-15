import { useEffect } from "react";
import { App } from "@capacitor/app";
import { Browser } from "@capacitor/browser";
import { Capacitor } from "@capacitor/core";
import { isPasswordRecoveryRedirect } from "@/lib/authRedirect";
import { supabase } from "@/lib/supabaseClient";
import useAuthStore from "@/hooks/useAuthStore";

async function acceptNativeAuthUrl(url: string): Promise<void> {
  if (!supabase || !url.startsWith("zenkai://login-callback")) return;

  const callback = new URL(url);
  const providerError = callback.searchParams.get("error_description");
  if (providerError) {
    useAuthStore.getState().setAuthError(providerError);
    return;
  }

  const code = callback.searchParams.get("code");
  if (!code) return;

  try {
    await Browser.close();
  } catch {
    // Android may already have dismissed the Custom Tab.
  }

  const { data, error } = await supabase.auth.exchangeCodeForSession(code);
  if (error) {
    useAuthStore.getState().setAuthError(error.message);
    return;
  }
  const authStore = useAuthStore.getState();
  authStore.setAuthError(null);
  authStore.setSession(data.session);
  if (isPasswordRecoveryRedirect(url)) {
    authStore.setRecoveryMode(true);
    if (typeof window !== "undefined") window.location.hash = "/account";
  }
}

export default function AuthBootstrap() {
  const setSession = useAuthStore((state) => state.setSession);
  const setReady = useAuthStore((state) => state.setReady);
  const setRecoveryMode = useAuthStore((state) => state.setRecoveryMode);

  useEffect(() => {
    if (!supabase) {
      setReady(true);
      return;
    }

    let active = true;
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event, session) => {
      if (!active) return;
      setSession(session);
      if (event === "PASSWORD_RECOVERY") {
        setRecoveryMode(true);
        if (typeof window !== "undefined") window.location.hash = "/account";
      }
    });

    void supabase.auth.getSession().then(({ data, error }) => {
      if (!active) return;
      if (error) console.warn("Could not restore the Zenkai session:", error.message);
      setSession(data.session);
      setReady(true);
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
      subscription.unsubscribe();
      if (appUrlListener) void appUrlListener.remove();
    };
  }, [setReady, setSession, setRecoveryMode]);

  return null;
}