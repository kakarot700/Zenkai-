import { create } from "zustand";
import type { Session, User } from "@supabase/supabase-js";

interface AuthState {
  user: User | null;
  session: Session | null;
  loading: boolean;
  recoveryMode: boolean;
  authError: string | null;
  setAuthError: (error: string | null) => void;
  setRecoveryMode: (active: boolean) => void;
  setSession: (session: Session | null) => void;
  setLoading: (loading: boolean) => void;
}

const useAuthStore = create<AuthState>((set) => ({
  user: null,
  session: null,
  loading: true,
  recoveryMode: false,
  authError: null,
  setAuthError: (authError) => set({ authError }),
  setRecoveryMode: (recoveryMode) => set({ recoveryMode }),
  setSession: (session) => set({ session, user: session?.user ?? null, loading: false, authError: null }),
  setLoading: (loading) => set({ loading }),
}));

export default useAuthStore;