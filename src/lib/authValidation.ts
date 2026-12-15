export type AuthMode = "signin" | "signup";

export interface AuthInput {
  mode: AuthMode;
  email: string;
  password: string;
  displayName?: string;
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizeEmail(email));
}

export function validateAuthInput(input: AuthInput): string | null {
  if (!isValidEmail(input.email)) return "Enter a valid email address.";
  if (input.password.length < 8) return "Use a password with at least 8 characters.";
  if (input.mode === "signup" && !input.displayName?.trim()) return "Enter a display name.";
  if (input.displayName && input.displayName.trim().length > 80) {
    return "Your display name must be 80 characters or fewer.";
  }
  return null;
}