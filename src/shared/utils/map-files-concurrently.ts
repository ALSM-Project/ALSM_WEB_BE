/** Drain in-flight file operations before returning an error to the caller. */
export async function mapFilesConcurrently<T, R>(
  files: readonly T[],
  action: (file: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  for (let offset = 0; offset < files.length; offset += 8) {
    const chunk = await Promise.allSettled(files.slice(offset, offset + 8).map(action));
    for (const item of chunk) {
      if (item.status === 'rejected') throw item.reason;
      results.push(item.value);
    }
  }
  return results;
}
