import 'server-only';

// Server-side access to the engine and the registry. Route handlers in
// app/api call these; the engine token never leaves the server.

const engineUrl = () => process.env.ENGINE_URL ?? 'http://127.0.0.1:4100';

export function engineFetch(path: string, init: RequestInit = {}) {
  const token = process.env.ENGINE_TOKEN;
  if (!token) throw new Error('ENGINE_TOKEN is not set');
  return fetch(`${engineUrl()}${path}`, {
    ...init,
    cache: 'no-store',
    headers: { ...init.headers, authorization: `Bearer ${token}` },
  });
}

export const registryHost = () => process.env.REGISTRY_HOST ?? 'localhost:5050';

/** Passes an SSE response from the engine straight to the browser. */
export function sse(body: ReadableStream<Uint8Array> | null) {
  return new Response(body, {
    headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive' },
  });
}
