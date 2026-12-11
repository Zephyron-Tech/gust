// A fixed-window rate limit per client address, in memory. Gust runs one web
// process, so memory is enough; a restart forgets the counts.

/** The client's address as Traefik passes it on (Traefik overwrites both for outside clients). */
export const IP_HEADERS = ['x-real-ip', 'x-forwarded-for'];

/** The client's address as Traefik passed it on, or 'unknown'. */
export function requestIp(req: Request): string {
  for (const h of IP_HEADERS) {
    const v = req.headers.get(h)?.split(',')[0]?.trim();
    if (v) return v.slice(0, 64);
  }
  return 'unknown';
}

type Window = { start: number; count: number };
const buckets = new Map<string, Window>();
let lastSweep = 0;

/** Whether one more request in `bucket` from `key` is allowed: at most `max` per `windowMs`. */
export function hit(bucket: string, key: string, max: number, windowMs: number, now = Date.now()) {
  if (now - lastSweep > 60_000) {
    for (const [k, w] of buckets) if (now - w.start >= windowMs * 2) buckets.delete(k);
    lastSweep = now;
  }
  const id = `${bucket}|${key}`;
  const w = buckets.get(id);
  if (!w || now - w.start >= windowMs) {
    buckets.set(id, { start: now, count: 1 });
    return { ok: true, retryAfter: 0 };
  }
  w.count++;
  if (w.count <= max) return { ok: true, retryAfter: 0 };
  return { ok: false, retryAfter: Math.ceil((w.start + windowMs - now) / 1000) };
}

/** A 429 response when the request is over the limit, else null. */
export function rateLimit(req: Request, bucket: string, max: number, windowMs = 60_000): Response | null {
  const r = hit(bucket, requestIp(req), max, windowMs);
  if (r.ok) return null;
  return Response.json({ error: 'Too many requests. Try again later.' }, { status: 429, headers: { 'retry-after': String(r.retryAfter) } });
}
