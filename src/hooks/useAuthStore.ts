import { create } from "zustand";
import type { Session, User } from "@supabase/supabase-js";

interface AuthState {
  session: Session | null;
  user: User | null;
  ready: boolean;
  recoveryMode: boolean;
  authError: string | null;
  setSession: (session: Session | null) => void;
  setReady: (ready: boolean) => void;
  setRecoveryMode: (active: boolean) => void;
  setAuthError: (error: string | null) => void;
}

const useAuthStore = create<AuthState>((set) => ({
  session: null,
  user: null,
  ready: false,
  recoveryMode: false,
  authError: null,
  setSession: (session) => set({ session, user: session?.user ?? null }),
  setReady: (ready) => set({ ready }),
  setRecoveryMode: (recoveryMode) => set({ recoveryMode }),
  setAuthError: (authError) => set({ authError }),
}));

export default useAuthStore;