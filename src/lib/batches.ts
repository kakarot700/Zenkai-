/** Hydrate a whole followed list without flooding either provider. */
export async function mapInBatches<T, R>(items: T[], load: (item: T) => Promise<R>, cancelled: () => boolean) {
  const results: R[] = [];
  for (let i = 0; i < items.length && !cancelled(); i += 4) {
    results.push(...await Promise.all(items.slice(i, i + 4).map(load)));
  }
  return results;
}
