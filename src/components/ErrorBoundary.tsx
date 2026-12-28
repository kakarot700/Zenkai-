import { Component, type ErrorInfo, type ReactNode } from "react";
import { isChunkLoadError } from "@/lib/lazyWithRetry";

export type ErrorBoundaryVariant = "page" | "route" | "player" | "sheet";

export interface ErrorBoundaryProps {
  children: ReactNode;
  variant?: ErrorBoundaryVariant;
  name?: string;
  /** Changing this key automatically resets a caught error (e.g. route pathname). */
  resetKey?: string | number;
  onReset?: () => void;
  onError?: (error: Error, info: ErrorInfo) => void;
}

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    this.props.onError?.(error, info);
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  private handleReset = (): void => {
    this.setState({ error: null });
    this.props.onReset?.();
  };

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;

    const variant = this.props.variant ?? "page";
    const chunkError = isChunkLoadError(error);
    const label = this.props.name || "section";

    if (variant === "sheet") {
      return (
        <div
          role="alert"
          data-testid={`error-boundary-${this.props.name ?? "sheet"}`}
          className="fixed bottom-6 left-1/2 z-[80] flex -translate-x-1/2 items-center gap-3 rounded-2xl glass liquid-primary px-4 py-3 text-[13px] text-white shadow-xl"
        >
          <span>{label} encountered an error.</span>
          <button
            type="button"
            onClick={this.handleReset}
            className="rounded-full bg-white/15 px-3 py-1 text-[12px] font-semibold text-white hover:bg-white/25"
          >
            Dismiss
          </button>
        </div>
      );
    }

    if (variant === "player") {
      return (
        <div
          role="alert"
          data-testid="error-boundary-player"
          className="flex min-h-[260px] w-full flex-col items-center justify-center gap-3 rounded-2xl bg-black/80 px-6 py-10 text-center"
        >
          <h2 className="text-lg font-semibold text-white">
            {chunkError ? "Player update required" : "Player interrupted"}
          </h2>
          <p className="max-w-md text-[13px] text-white/65">
            {error.message || "The video player hit an unexpected error."}
          </p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={this.handleReset}
              className="rounded-full glass liquid-primary px-4 py-2 text-[12.5px] font-semibold text-[var(--ink)] transition hover:bg-white/15"
            >
              Retry player
            </button>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="rounded-full bg-white/10 px-4 py-2 text-[12.5px] font-semibold text-white/85 transition hover:bg-white/20"
            >
              Reload
            </button>
          </div>
        </div>
      );
    }

    const minH = variant === "route" ? "min-h-[60vh]" : "min-h-screen";
    return (
      <div
        role="alert"
        data-testid={`error-boundary-${this.props.name ?? variant}`}
        className={`flex ${minH} flex-col items-center justify-center gap-4 px-6 text-center`}
      >
        <h1 className="text-3xl font-semibold tracking-[-0.02em] text-white">
          {chunkError ? "Update available or offline" : "Something went wrong"}
        </h1>
        <p className="max-w-md text-[14px] text-white/60">
          {chunkError
            ? "This page could not be loaded because a newer version was deployed or your connection was interrupted. Reload to continue."
            : `${error.message || "An unexpected error occurred."} A reload usually fixes it.`}
        </p>
        <div className="flex items-center gap-2">
          {variant === "route" && (
            <button
              type="button"
              onClick={this.handleReset}
              className="rounded-full bg-white/10 px-5 py-2.5 text-[13px] font-semibold text-white/90 transition hover:bg-white/20"
            >
              Try again
            </button>
          )}
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="rounded-full glass liquid-primary px-5 py-2.5 text-[13px] font-semibold text-[var(--ink)] transition hover:bg-white/15"
          >
            Reload
          </button>
        </div>
      </div>
    );
  }
}

export default ErrorBoundary;
