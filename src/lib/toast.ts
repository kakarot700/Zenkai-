import { create } from "zustand";

export type ToastKind = "info" | "success" | "error";

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface ToastOptions {
  detail?: string;
  duration?: number;
  action?: ToastAction;
}

export interface Toast {
  id: number;
  message: string;
  detail?: string;
  kind: ToastKind;
  duration: number;
  action?: ToastAction;
}

interface ToastStore {
  toasts: Toast[];
  push: (message: string, kind?: ToastKind, options?: ToastOptions) => number;
  remove: (id: number) => void;
}

let counter = 0;

const useToasts = create<ToastStore>((set) => ({
  toasts: [],
  push: (message, kind = "info", options) => {
    const id = ++counter;
    const duration = options?.duration ?? (options?.action ? 5200 : 3400);
    const next: Toast = {
      id,
      message,
      detail: options?.detail,
      kind,
      duration,
      action: options?.action,
    };
    set((state) => ({ toasts: [...state.toasts.slice(-3), next] }));
    return id;
  },
  remove: (id) => set((state) => ({ toasts: state.toasts.filter((t) => t.id !== id) })),
}));

export default useToasts;
