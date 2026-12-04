/* Downloads a big model file once and keeps it in the browser's Cache Storage, so the second visit is instant.
 * Reports progress as it goes.
 */

export async function isCached(url, cacheName) {
  try { return !!(await (await caches.open(cacheName)).match(url)); } catch (err) { return false; }
}

/** Returns a Uint8Array with the file's bytes. onProgress(bytesSoFar, totalBytes) - total is 0 if unknown. */
export async function fetchCached(url, cacheName, onProgress) {
  let cache = null;
  try { cache = await caches.open(cacheName); } catch (err) { /* private mode etc: just no caching */ }
  if (cache) {
    const hit = await cache.match(url);
    if (hit) {
      const bytes = new Uint8Array(await hit.arrayBuffer());
      if (onProgress) onProgress(bytes.length, bytes.length);
      return bytes;
    }
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download failed (${res.status}) for ${url}`);
  const total = Number(res.headers.get("content-length")) || 0;
  // the clone is written to the cache while we read the original for progress
  const saving = cache ? cache.put(url, res.clone()).catch(() => { /* out of space: carry on without saving */ }) : null;
  const reader = res.body.getReader();
  let bytes = total ? new Uint8Array(total) : null;
  const chunks = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (bytes) {
      if (got + value.length > bytes.length) throw new Error("download was bigger than the server said");
      bytes.set(value, got);
    } else {
      chunks.push(value);
    }
    got += value.length;
    if (onProgress) onProgress(got, total);
  }
  if (bytes && got !== total) throw new Error(`download was cut short (${got} of ${total} bytes)`);
  if (!bytes) {
    bytes = new Uint8Array(got);
    let o = 0;
    for (const c of chunks) { bytes.set(c, o); o += c.length; }
  }
  if (saving) await saving;
  return bytes;
}
