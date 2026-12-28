import { useEffect, useState, type FormEvent } from "react";
import { FcGoogle } from "react-icons/fc";
import { Browser } from "@capacitor/browser";
import { Capacitor } from "@capacitor/core";
import { Link } from "react-router-dom";
import { BsArrowLeft, BsCheckCircleFill, BsEnvelope, BsLock, BsPerson } from "react-icons/bs";
import useAuthStore from "@/hooks/useAuthStore";
import { getAuthRedirectUrl, getSupabaseClient, isSupabaseConfigured } from "@/lib/supabaseClient";

type AuthMode = "sign-in" | "sign-up" | "reset" | "magic-link";

export default function AccountPage() {
  const user = useAuthStore((state) => state.user);
  const ready = useAuthStore((state) => state.ready);
  const recoveryMode = useAuthStore((state) => state.recoveryMode);
  const authError = useAuthStore((state) => state.authError);
  const [mode, setMode] = useState<AuthMode>("sign-in");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (!user || !isSupabaseConfigured) return;
    let active = true;
    const fallback = typeof user.user_metadata?.display_name === "string"
      ? user.user_metadata.display_name
      : "";
    setDisplayName(fallback);
    void getSupabaseClient()
      .then((client) => {
        if (!active || !client) return undefined;
        return client
          .from("zenkai_profiles")
          .select("display_name")
          .eq("id", user.id)
          .maybeSingle();
      })
      .then((result) => {
        if (active && result?.data?.display_name) setDisplayName(result.data.display_name);
      })
      .catch(() => {
        // Keep the user_metadata fallback when the profile lookup or client chunk fails.
      });
    return () => { active = false; };
  }, [user]);

  const submitAuth = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!isSupabaseConfigured) return;
    setLoading(true);
    setMessage("");
    setError("");
    try {
      const client = await getSupabaseClient();
      if (!client) return;
      if (mode === "magic-link") {
        const { error: magicError } = await client.auth.signInWithOtp({
          email: email.trim().toLowerCase(),
          options: {
            shouldCreateUser: false,
            emailRedirectTo: getAuthRedirectUrl(),
          },
        });
        if (magicError) throw magicError;
        setMessage("Your sign-in link has been sent. Open it on this device to continue.");
        return;
      }

      if (mode === "reset") {
        const { error: resetError } = await client.auth.resetPasswordForEmail(email.trim(), {
          redirectTo: getAuthRedirectUrl("recovery"),
        });
        if (resetError) throw resetError;
        setMessage("If that email is registered, password reset instructions will be sent.");
        setMode("sign-in");
        return;
      }

      if (mode === "sign-up") {
        const { data, error: authError } = await client.auth.signUp({
          email: email.trim(),
          password,
          options: {
            data: { display_name: name.trim() },
            emailRedirectTo: getAuthRedirectUrl(),
          },
        });
        if (authError) throw authError;

        if (data.session) {
          setMessage("Your Zenkai account is ready. Your library is being synced.");
        } else {
          setMessage("Account created. Check your email to confirm your address, then come back to sign in.");
          setMode("sign-in");
        }
      } else {
        const { error: authError } = await client.auth.signInWithPassword({
          email: email.trim(),
          password,
        });
        if (authError) throw authError;
        setMessage("Signed in. Your Zenkai library is syncing.");
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Authentication failed. Please try again.");
    } finally {
      setLoading(false);
    }
  };

  const signInWithGoogle = async () => {
    if (!isSupabaseConfigured) return;
    setLoading(true);
    setMessage("");
    setError("");
    useAuthStore.getState().setAuthError(null);
    try {
      const client = await getSupabaseClient();
      if (!client) return;
      const native = Capacitor.isNativePlatform();
      const { data, error: authError } = await client.auth.signInWithOAuth({
        provider: "google",
        options: {
          redirectTo: getAuthRedirectUrl(),
          skipBrowserRedirect: native,
          queryParams: { prompt: "select_account" },
        },
      });
      if (authError) throw authError;
      if (native && data.url) await Browser.open({ url: data.url });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Google sign-in could not be started.");
    } finally {
      setLoading(false);
    }
  };

  const saveProfile = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!isSupabaseConfigured || !user) return;
    const cleanName = displayName.trim();
    if (!cleanName || cleanName.length > 80) {
      setError("Choose a display name between 1 and 80 characters.");
      return;
    }
    setLoading(true);
    setError("");
    setMessage("");
    try {
      const client = await getSupabaseClient();
      if (!client) return;
      const { error: profileError } = await client.from("zenkai_profiles").upsert({
        id: user.id,
        display_name: cleanName,
        updated_at: new Date().toISOString(),
      });
      if (profileError) throw profileError;
      const { error: metadataError } = await client.auth.updateUser({
        data: { display_name: cleanName },
      });
      if (metadataError) throw metadataError;
      setMessage("Profile saved.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save your profile.");
    } finally {
      setLoading(false);
    }
  };

  const saveNewPassword = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!isSupabaseConfigured || newPassword.length < 8) {
      setError("Use a password with at least 8 characters.");
      return;
    }
    setLoading(true);
    setError("");
    setMessage("");
    try {
      const client = await getSupabaseClient();
      if (!client) return;
      const { error: updateError } = await client.auth.updateUser({ password: newPassword });
      if (updateError) throw updateError;
      useAuthStore.getState().setRecoveryMode(false);
      setNewPassword("");
      setMessage("Your password has been updated.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not update your password.");
    } finally {
      setLoading(false);
    }
  };

  const signOut = async () => {
    if (!isSupabaseConfigured) return;
    setLoading(true);
    setError("");
    try {
      const client = await getSupabaseClient();
      if (!client) return;
      const { error: authError } = await client.auth.signOut();
      useAuthStore.getState().setRecoveryMode(false);
      if (authError) setError(authError.message);
      else setMessage("You have signed out. Your local library remains on this device.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not sign out.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <main className="mx-auto w-full max-w-2xl px-4 pb-32 pt-24 sm:px-6">
      <Link to="/" className="mb-5 inline-flex items-center gap-2 text-[12px] font-semibold text-[var(--ink-soft)] transition hover:text-white">
        <BsArrowLeft size={14} /> Back to Zenkai
      </Link>

      <section data-tour="account-card" className="glass-strong liquid-light overflow-hidden rounded-[28px] border border-white/10 p-5 shadow-2xl sm:p-8">
        <div className="mb-6">
          <p className="mb-2 text-[10px] font-bold uppercase tracking-[0.22em] text-[var(--accent)]">
            Zenkai account
          </p>
          <h1 className="text-[26px] font-semibold tracking-[-0.04em] text-white sm:text-[32px]">
            {user ? "Your account" : mode === "sign-in" ? "Welcome back" : mode === "sign-up" ? "Create your account" : mode === "magic-link" ? "Sign in without a password" : "Reset your password"}
          </h1>
          <p className="mt-2 max-w-lg text-[13px] leading-relaxed text-white/60">
            {user
              ? "Your profile and anime library can follow you between devices."
              : "Use Google, an email link or your password. You can also continue as a guest."}
          </p>
        </div>

        {!isSupabaseConfigured ? (
          <div className="rounded-2xl border border-amber-300/20 bg-amber-200/[0.06] p-4 text-[13px] leading-relaxed text-amber-100">
            Account services are not configured on this deployment yet. Local browsing still works. <Link to="/" className="ml-1 font-semibold underline">Continue as guest</Link>.
          </div>
        ) : !ready ? (
          <div className="flex items-center gap-3 rounded-2xl bg-white/[0.05] p-4 text-[13px] text-white/70">
            <span className="h-4 w-4 animate-spin rounded-full border-2 border-white/20 border-t-white" />
            Restoring your session…
          </div>
        ) : recoveryMode && user ? (
          <div className="space-y-5">
            <div>
              <h2 className="text-lg font-semibold text-white">Choose a new password</h2>
              <p className="mt-1 text-[12px] text-white/55">Your reset link has been verified. Set a new password for this account.</p>
            </div>
            <form onSubmit={(event) => void saveNewPassword(event)} className="space-y-3">
              <input
                value={newPassword}
                onChange={(event) => setNewPassword(event.target.value)}
                type="password"
                required
                minLength={8}
                autoComplete="new-password"
                placeholder="New password (at least 8 characters)"
                className="w-full rounded-2xl border border-white/10 bg-black/20 px-4 py-3 text-[14px] text-white outline-none transition placeholder:text-white/35 focus:border-white/30"
              />
              <button disabled={loading} className="w-full rounded-full bg-white px-5 py-3 text-[12px] font-bold text-[#15182b] disabled:opacity-50">
                {loading ? "Updating…" : "Update password"}
              </button>
            </form>
          </div>
        ) : user ? (
          <div className="space-y-5">
            <div className="flex items-center gap-3 rounded-2xl bg-white/[0.05] p-4">
              <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-white/10 text-lg font-bold text-white">
                {(displayName || user.email || "Z").slice(0, 1).toUpperCase()}
              </div>
              <div className="min-w-0">
                <p className="truncate text-[14px] font-semibold text-white">{displayName || "Zenkai member"}</p>
                <p className="truncate text-[12px] text-white/50">{user.email}</p>
              </div>
              <span className="ml-auto shrink-0 text-[11px] font-semibold text-emerald-200">
                <BsCheckCircleFill className="mr-1 inline" /> Signed in
              </span>
            </div>

            <form onSubmit={saveProfile} className="space-y-3">
              <label className="block text-[11px] font-semibold text-white/65" htmlFor="zenkai-display-name">Display name</label>
              <input
                id="zenkai-display-name"
                value={displayName}
                onChange={(event) => setDisplayName(event.target.value)}
                maxLength={80}
                autoComplete="name"
                className="w-full rounded-2xl border border-white/10 bg-black/20 px-4 py-3 text-[14px] text-white outline-none transition placeholder:text-white/30 focus:border-white/30"
                placeholder="Your name"
              />
              <button disabled={loading} className="rounded-full bg-white px-5 py-2.5 text-[12px] font-bold text-[#15182b] transition hover:bg-white/90 disabled:opacity-50">
                {loading ? "Saving…" : "Save profile"}
              </button>
            </form>

            <div className="border-t border-white/10 pt-4">
              <div className="mb-3 text-[12px] leading-relaxed text-white/55">
                Your My List, watched episodes, history, reminders and appearance preferences sync to this account. Downloads stay on the device where they were saved.
              </div>
              <button type="button" onClick={() => void signOut()} disabled={loading} className="rounded-full border border-white/15 px-5 py-2.5 text-[12px] font-semibold text-white/75 transition hover:bg-white/10 disabled:opacity-50">
                Sign out
              </button>
            </div>
          </div>
        ) : (
          <>
            <button type="button" onClick={() => void signInWithGoogle()} disabled={loading || !isSupabaseConfigured} className="flex w-full items-center justify-center gap-3 rounded-full bg-white px-5 py-3 text-[13px] font-bold text-[#171717] transition hover:bg-white/90 disabled:opacity-50">
              <FcGoogle size={19} /> Continue with Google
            </button>
            <div className="my-5 flex items-center gap-3 text-[10px] font-bold uppercase tracking-[0.18em] text-white/35">
              <span className="h-px flex-1 bg-white/10" /> or use email <span className="h-px flex-1 bg-white/10" />
            </div>
            {mode !== "reset" && mode !== "magic-link" ? (
              <div className="mb-5 grid grid-cols-2 rounded-full bg-black/20 p-1">
                <button type="button" onClick={() => { setMode("sign-in"); setMessage(""); setError(""); }} className={`rounded-full px-4 py-2.5 text-[12px] font-semibold transition ${mode === "sign-in" ? "bg-white text-[#15182b]" : "text-white/60 hover:text-white"}`}>
                  Sign in
                </button>
                <button type="button" onClick={() => { setMode("sign-up"); setMessage(""); setError(""); }} className={`rounded-full px-4 py-2.5 text-[12px] font-semibold transition ${mode === "sign-up" ? "bg-white text-[#15182b]" : "text-white/60 hover:text-white"}`}>
                  Create account
                </button>
              </div>
            ) : (
              <p className="mb-5 text-[13px] text-white/60">{mode === "magic-link" ? "Enter your email and we’ll send a password-free sign-in link." : "Enter your account email and we’ll send a secure reset link."}</p>
            )}

            <form onSubmit={(event) => void submitAuth(event)} className="space-y-3">
              {mode === "sign-up" && (
                <label className="relative block">
                  <BsPerson className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-white/35" size={15} />
                  <input value={name} onChange={(event) => setName(event.target.value)} required maxLength={80} autoComplete="name" placeholder="Display name" className="w-full rounded-2xl border border-white/10 bg-black/20 py-3 pl-11 pr-4 text-[14px] text-white outline-none transition placeholder:text-white/35 focus:border-white/30" />
                </label>
              )}
              <label className="relative block">
                <BsEnvelope className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-white/35" size={14} />
                <input value={email} onChange={(event) => setEmail(event.target.value)} type="email" required autoCapitalize="none" autoComplete="email" placeholder="Email address" className="w-full rounded-2xl border border-white/10 bg-black/20 py-3 pl-11 pr-4 text-[14px] text-white outline-none transition placeholder:text-white/35 focus:border-white/30" />
              </label>
              {mode !== "reset" && mode !== "magic-link" && <label className="relative block">
                <BsLock className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-white/35" size={14} />
                <input value={password} onChange={(event) => setPassword(event.target.value)} type="password" required minLength={8} autoComplete={mode === "sign-up" ? "new-password" : "current-password"} placeholder="Password (at least 8 characters)" className="w-full rounded-2xl border border-white/10 bg-black/20 py-3 pl-11 pr-4 text-[14px] text-white outline-none transition placeholder:text-white/35 focus:border-white/30" />
              </label>}
              <button disabled={loading} className="mt-2 w-full rounded-full bg-white px-5 py-3 text-[12px] font-bold text-[#15182b] transition hover:bg-white/90 disabled:opacity-50">
                {loading ? "Please wait…" : mode === "reset" ? "Send reset link" : mode === "magic-link" ? "Email me a sign-in link" : mode === "sign-in" ? "Sign in to Zenkai" : "Create my account"}
              </button>
            </form>
            {mode === "reset" || mode === "magic-link" ? (
              <button type="button" onClick={() => { setMode("sign-in"); setMessage(""); setError(""); }} className="mt-4 text-[12px] font-semibold text-white/60 transition hover:text-white">
                Back to sign in
              </button>
            ) : mode === "sign-in" ? (
              <div className="mt-4 flex flex-wrap gap-x-5 gap-y-2">
                <button type="button" onClick={() => { setMode("magic-link"); setMessage(""); setError(""); }} className="text-[12px] font-semibold text-white/60 transition hover:text-white">Email me a sign-in link</button>
                <button type="button" onClick={() => { setMode("reset"); setMessage(""); setError(""); }} className="text-[12px] font-semibold text-white/60 transition hover:text-white">Forgot password?</button>
              </div>
            ) : null}
            <div className="mt-6 border-t border-white/10 pt-5 text-center">
              <p className="mb-3 text-[11px] leading-relaxed text-white/45">No account needed. You can browse and keep a local library as a guest.</p>
              <Link to="/" className="inline-flex rounded-full border border-white/15 px-5 py-2.5 text-[12px] font-semibold text-white/85 transition hover:bg-white/10">Continue as guest</Link>
            </div>
          </>
        )}

        {(message || error || authError) && (
          <p role="status" className={`mt-4 rounded-2xl p-3 text-[12px] leading-relaxed ${error ? "border border-rose-300/20 bg-rose-200/[0.06] text-rose-100" : "border border-emerald-300/20 bg-emerald-200/[0.06] text-emerald-100"}`}>
            {error || authError || message}
          </p>
        )}
      </section>
    </main>
  );
}