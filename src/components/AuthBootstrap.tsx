import { useEffect } from "react";
import { App } from "@capacitor/app";
import { Browser } from "@capacitor/browser";
import { Capacitor } from "@capacitor/core";
import { isPasswordRecoveryRedirect } from "@/lib/authRedirect";
import { getSupabaseClient, isSupabaseConfigured } from "@/lib/supabaseClient";
import useAuthStore from "@/hooks/useAuthStore";

async function acceptNativeAuthUrl(url: string): Promise<void> {
  if (
    !isSupabaseConfigured ||
    !url.startsWith("zenkai://login-callback")
  ) {
    return;
  }
  const client = await getSupabaseClient();
  if (!client) return;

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

  const { data, error } = await client.auth.exchangeCodeForSession(code);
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
    if (!isSupabaseConfigured) {
      setReady(true);
      return;
    }

    let active = true;
    let authSubscription: { unsubscribe: () => void } | undefined;
    let appUrlListener: { remove: () => Promise<void> } | undefined;

    void getSupabaseClient()
      .then((client) => {
        if (!active) return;
        if (!client) {
          setReady(true);
          return;
        }

        const {
          data: { subscription },
        } = client.auth.onAuthStateChange((event, session) => {
          if (!active) return;
          setSession(session);
          if (event === "PASSWORD_RECOVERY") {
            setRecoveryMode(true);
            if (typeof window !== "undefined") window.location.hash = "/account";
          }
        });
        authSubscription = subscription;

        void client.auth.getSession().then(({ data, error }) => {
          if (!active) return;
          if (error) console.warn("Could not restore the Zenkai session:", error.message);
          setSession(data.session);
          setReady(true);
        });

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
      })
      .catch((error) => {
        if (!active) return;
        console.warn("Could not initialize Zenkai auth:", error);
        setReady(true);
      });

    return () => {
      active = false;
      authSubscription?.unsubscribe();
      if (appUrlListener) void appUrlListener.remove();
    };
  }, [setReady, setSession, setRecoveryMode]);

  return null;
}