import { useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import useAuthStore from "@/hooks/useAuthStore";
import useCurrentUser from "@/hooks/useCurrentUser";
import { authRedirectUrl, supabase } from "@/lib/supabaseClient";
import { isValidEmail, normalizeEmail, validateAuthInput } from "@/lib/authValidation";
import { useCloudSyncStore } from "@/components/CloudSyncBootstrap";

type AccountMode = "signin" | "signup" | "reset";

function syncLabel(status: string): string {
  if (status === "syncing") return "Syncing your library…";
  if (status === "synced") return "Your library is saved to your account";
  if (status === "error") return "Cloud sync needs attention";
  return "Cloud sync will start after sign-in";
}

export default function AccountPage() {
  const navigate = useNavigate();
  const user = useAuthStore((state) => state.user);
  const loading = useAuthStore((state) => state.loading);
  const recoveryMode = useAuthStore((state) => state.recoveryMode);
  const profile = useCurrentUser((state) => state.data);
  const syncStatus = useCloudSyncStore((state) => state.status);
  const syncError = useCloudSyncStore((state) => state.error);
  const [mode, setMode] = useState<AccountMode>("signin");
  const [displayName, setDisplayName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  const runAuth = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setMessage("");
    setError("");

    if (!supabase) {
      setError("Account sign-in is not configured yet. Please try again after the next site update.");
      return;
    }

    if (mode === "reset") {
      if (!isValidEmail(email)) {
        setError("Enter a valid email address.");
        return;
      }
      setBusy(true);
      try {
        const { error: resetError } = await supabase.auth.resetPasswordForEmail(normalizeEmail(email), {
          redirectTo: `${authRedirectUrl}/#/account`,
        });
        if (resetError) throw resetError;
        setMessage("Password reset instructions have been sent if that email has an account.");
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Could not send reset instructions.");
      } finally {
        setBusy(false);
      }
      return;
    }

    const validation = validateAuthInput({ mode, email, password, displayName });
    if (validation) {
      setError(validation);
      return;
    }

    setBusy(true);
    try {
      const normalizedEmail = normalizeEmail(email);
      if (mode === "signup") {
        const { data, error: signUpError } = await supabase.auth.signUp({
          email: normalizedEmail,
          password,
          options: {
            data: { display_name: displayName.trim() },
            emailRedirectTo: `${authRedirectUrl}/#/account`,
          },
        });
        if (signUpError) throw signUpError;
        if (data.session) {
          setMessage("Your account is ready. Your device library is being synced.");
          navigate("/mylist");
        } else {
          setMessage("Check your email to confirm your account, then return here to sign in.");
          setMode("signin");
          setPassword("");
        }
      } else {
        const { error: signInError } = await supabase.auth.signInWithPassword({
          email: normalizedEmail,
          password,
        });
        if (signInError) throw signInError;
        navigate("/mylist");
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Authentication failed. Please try again.");
    } finally {
      setBusy(false);
    }
  };

  const updateRecoveredPassword = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError("");
    setMessage("");
if (!supabase) return;
    if (newPassword.length < 8) {
      setError("Use a password with at least 8 characters.");
      return;
    }
    setBusy(true);
    try {
      const { error: updateError } = await supabase.auth.updateUser({ password: newPassword });
      if (updateError) throw updateError;
      useAuthStore.getState().setRecoveryMode(false);
      setNewPassword("");
      setMessage("Your password has been updated.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not update your password.");
    } finally {
      setBusy(false);
    }
  };

  const signOut = async () => {
    if (!supabase) return;
    setBusy(true);
    setError("");
    try {
      const { error: signOutError } = await supabase.auth.signOut();
      if (signOutError) throw signOutError;
      useAuthStore.getState().setRecoveryMode(false);
      useCurrentUser.getState().mutate({ name: "Zenkai", email: "" });
      setMessage("You are signed out. Your local library remains on this device.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not sign out.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="mx-auto min-h-[75vh] w-full max-w-5xl px-4 pb-24 pt-28 sm:px-6">
      <div className="mb-8">
        <Link to="/" className="text-[12px] font-medium text-[var(--ink-soft)] transition hover:text-[var(--ink)]">← Back to Zenkai</Link>
        <p className="mt-7 text-[11px] font-semibold uppercase tracking-[0.22em] text-[var(--ink-soft)]">Your Zenkai account</p>
        <h1 className="mt-2 text-3xl font-semibold tracking-[-0.04em] text-[var(--ink)] sm:text-4xl">Your anime life, synced.</h1>
        <p className="mt-3 max-w-xl text-sm leading-6 text-[var(--ink-soft)]">Keep your list, episode progress, favourites and settings with you across devices. Guest mode still works without an account.</p>
      </div>

      {loading ? (
        <div className="text-sm text-[var(--ink-soft)]">Checking your session…</div>
      ) : recoveryMode && user ? (
        <section className="max-w-xl rounded-3xl border border-white/10 bg-black/10 p-6 sm:p-8">
          <p className="text-[11px] uppercase tracking-[0.18em] text-[var(--ink-soft)]">Password recovery</p>
          <h2 className="mt-2 text-2xl font-semibold text-[var(--ink)]">Choose a new password</h2>
          <form onSubmit={(event) => void updateRecoveredPassword(event)} className="mt-6 space-y-4">
            <input type="password" autoComplete="new-password" value={newPassword} onChange={(event) => setNewPassword(event.target.value)} className="w-full rounded-2xl border border-white/10 bg-black/15 px-4 py-3 text-sm text-[var(--ink)] outline-none transition focus:border-white/30" placeholder="At least 8 characters" />
            {error && <p role="alert" className="text-xs text-rose-200">{error}</p>}
            {message && <p role="status" className="text-xs text-emerald-100">{message}</p>}
            <button type="submit" disabled={busy} className="rounded-full bg-white px-5 py-2.5 text-sm font-semibold text-black disabled:opacity-50">{busy ? "Updating…" : "Update password"}</button>
          </form>
        </section>
      ) : user ? (
        <section className="max-w-xl rounded-3xl border border-white/10 bg-black/10 p-6 sm:p-8">
          <p className="text-[11px] uppercase tracking-[0.18em] text-[var(--ink-soft)]">Signed in</p>
          <h2 className="mt-2 text-2xl font-semibold text-[var(--ink)]">{profile.name || user.email}</h2>
          <p className="mt-1 text-sm text-[var(--ink-soft)]">{user.email}</p>
          <div className="mt-6 border-t border-white/10 pt-5">
            <p className="text-sm font-medium text-[var(--ink)]">{syncLabel(syncStatus)}</p>
            {syncStatus === "error" && <p className="mt-2 text-xs leading-5 text-rose-300">{syncError}</p>}
            {syncStatus === "synced" && <p className="mt-1 text-xs text-[var(--ink-soft)]">Last saved {new Date(useCloudSyncStore.getState().lastSyncedAt ?? Date.now()).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</p>}
          </div>
          <div className="mt-7 flex flex-wrap gap-3">
            <Link to="/mylist" className="rounded-full bg-white px-5 py-2.5 text-sm font-semibold text-black transition hover:bg-white/90">Open My List</Link>
            <button type="button" disabled={busy} onClick={() => void signOut()} className="rounded-full border border-white/15 px-5 py-2.5 text-sm font-medium text-[var(--ink)] transition hover:bg-white/5 disabled:opacity-50">{busy ? "Signing out…" : "Sign out"}</button>
          </div>
        </section>
      ) : (
        <section className="max-w-xl rounded-3xl border border-white/10 bg-black/10 p-6 sm:p-8">
          {!supabase && <p className="mb-4 rounded-xl border border-amber-400/20 bg-amber-400/5 p-3 text-xs leading-5 text-amber-100">Account sign-in is not configured on this deployment yet.</p>}
          <div className="mb-6 flex gap-5 border-b border-white/10">
            <button type="button" onClick={() => { setMode("signin"); setMessage(""); setError(""); }} className={`pb-3 text-sm font-semibold transition ${mode === "signin" ? "border-b-2 border-[var(--ink)] text-[var(--ink)]" : "text-[var(--ink-soft)]"}`}>Sign in</button>
            <button type="button" onClick={() => { setMode("signup"); setMessage(""); setError(""); }} className={`pb-3 text-sm font-semibold transition ${mode === "signup" ? "border-b-2 border-[var(--ink)] text-[var(--ink)]" : "text-[var(--ink-soft)]"}`}>Create account</button>
          </div>

          <form onSubmit={(event) => void runAuth(event)} className="space-y-4">
            {mode === "signup" && (
              <label className="block">
                <span className="mb-2 block text-xs font-medium text-[var(--ink-soft)]">Display name</span>
                <input value={displayName} onChange={(event) => setDisplayName(event.target.value)} autoComplete="name" maxLength={80} className="w-full rounded-2xl border border-white/10 bg-black/15 px-4 py-3 text-sm text-[var(--ink)] outline-none transition focus:border-white/30" placeholder="What should we call you?" />
              </label>
            )}
            <label className="block">
              <span className="mb-2 block text-xs font-medium text-[var(--ink-soft)]">Email address</span>
              <input type="email" inputMode="email" autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} className="w-full rounded-2xl border border-white/10 bg-black/15 px-4 py-3 text-sm text-[var(--ink)] outline-none transition focus:border-white/30" placeholder="you@example.com" />
            </label>
            {mode !== "reset" && (
              <label className="block">
                <span className="mb-2 block text-xs font-medium text-[var(--ink-soft)]">Password</span>
                <input type="password" autoComplete={mode === "signup" ? "new-password" : "current-password"} value={password} onChange={(event) => setPassword(event.target.value)} className="w-full rounded-2xl border border-white/10 bg-black/15 px-4 py-3 text-sm text-[var(--ink)] outline-none transition focus:border-white/30" placeholder="At least 8 characters" />
              </label>
            )}
            {error && <p role="alert" className="rounded-xl border border-rose-400/20 bg-rose-400/5 p-3 text-xs leading-5 text-rose-200">{error}</p>}
            {message && <p role="status" className="rounded-xl border border-emerald-400/20 bg-emerald-400/5 p-3 text-xs leading-5 text-emerald-100">{message}</p>}
            <button type="submit" disabled={busy || !supabase} className="w-full rounded-full bg-white px-5 py-3 text-sm font-semibold text-black transition hover:bg-white/90 disabled:cursor-not-allowed disabled:opacity-50">
              {busy ? "Please wait…" : mode === "signup" ? "Create Zenkai account" : mode === "reset" ? "Send reset link" : "Sign in"}
            </button>
          </form>

          <div className="mt-5 flex flex-wrap items-center justify-between gap-3 text-xs text-[var(--ink-soft)]">
            {mode === "reset" ? (
              <button type="button" onClick={() => { setMode("signin"); setMessage(""); setError(""); }} className="hover:text-[var(--ink)]">Back to sign in</button>
            ) : (
              <button type="button" onClick={() => { setMode("reset"); setMessage(""); setError(""); }} className="hover:text-[var(--ink)]">Forgot password?</button>
            )}
            <span>Guest mode remains available.</span>
          </div>
        </section>
      )}
    </main>
  );
}
