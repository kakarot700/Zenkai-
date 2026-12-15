import { useEffect } from "react";
import { supabase } from "@/lib/supabaseClient";
import useAuthStore from "@/hooks/useAuthStore";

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
        window.location.hash = "/account";
      }
    });

    void supabase.auth.getSession().then(({ data, error }) => {
      if (!active) return;
      if (error) console.warn("Could not restore the Zenkai session:", error.message);
      setSession(data.session);
      setReady(true);
    });

    return () => {
      active = false;
      subscription.unsubscribe();
    };
  }, [setReady, setSession, setRecoveryMode]);

  return null;
}
