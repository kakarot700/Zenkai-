/** Normalize listener-registration APIs that may return a handle or a promise. */
export function normalizeListenerRegistration<T>(
  registration: T | PromiseLike<T>
): Promise<T> {
  return Promise.resolve(registration);
}
