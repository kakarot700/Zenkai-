import { useEffect } from "react";
import { supabase } from "@/lib/supabaseClient";
import useAuthStore from "@/hooks/useAuthStore";

export default function AuthBootstrap() {
  useEffect(() => {
    if (!supabase) {
      useAuthStore.getState().setLoading(false);
      return;
    }

    let active = true;
    const { data: listener } = supabase.auth.onAuthStateChange( (event, session) => {
      if (!active) return;
      useAuthStore.getState().setSession(session);
      if (event === "PASSWORD_RECOVERY") useAuthStore.getState().setRecoveryMode(true);
    });

    void supabase.auth.getSession().then(({ data, error }) => {
      if (!active) return;
      if (error) {
        useAuthStore.getState().setSession(null);
        return;
      }
      useAuthStore.getState().setSession(data.session);
    });

    return () => {
      active = false;
      listener.subscription.unsubscribe();
    };
  }, []);

  return null;
}