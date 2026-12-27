// Hardened peer fetch, shared by the desk page and by the agent action bridge.
//
// This module must not touch the document or localStorage: a partner site's agents run the
// bridge in a hidden frame that has no page, and the page itself may be loaded in Node for
// tests. Everything the caller needs to know about a refusal comes back as data.
import { parsePeerJson } from './schema-validator.js';

/* ------------------------------------------------------------------ */
/* hardened peer fetch                                                 */
/* ------------------------------------------------------------------ */

function concatChunks(chunks) {
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Fetch a peer manifest with strict hardening:
 * exact-origin allowlist re-check, CORS, no credentials, no referrer,
 * redirect:'error', no-store, AbortController timeout, incremental byte cap,
 * application/json content-type, strict JSON parse.
 */
export async function fetchPeerManifest(url, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 5000;
  const maxBytes = Number.isFinite(options.maxBytes) ? options.maxBytes : 65536;
  const allowedOrigins = Array.isArray(options.allowedOrigins) ? options.allowedOrigins : [];
  const expectedOrigin = typeof options.expectedOrigin === 'string' ? options.expectedOrigin : null;
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : (typeof fetch === 'function' ? fetch : null);
  const baseUrl = typeof options.baseUrl === 'string'
    ? options.baseUrl
    : (typeof window !== 'undefined' && window.location ? window.location.href : undefined);

  let parsedUrl;
  try {
    parsedUrl = new URL(url, baseUrl);
  } catch {
    return { ok: false, error: 'Invalid peer URL.' };
  }
  // Allowlist check #2: immediately before fetch().
  if (expectedOrigin && parsedUrl.origin !== expectedOrigin) {
    return { ok: false, error: `Origin mismatch: ${parsedUrl.origin} !== ${expectedOrigin}` };
  }
  if (allowedOrigins.length > 0 && !allowedOrigins.includes(parsedUrl.origin)) {
    return { ok: false, error: `Origin ${parsedUrl.origin} is not in the host allowlist.` };
  }
  if (!fetchImpl) {
    return { ok: false, error: 'No fetch implementation available.' };
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      mode: 'cors',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!response.ok) {
      return { ok: false, error: `HTTP ${response.status}`, status: response.status };
    }
    const contentType = response.headers.get('content-type') || '';
    if (!/application\/json/i.test(contentType)) {
      return { ok: false, error: `Content-Type "${contentType}" is not application/json.`, status: response.status };
    }

    let text;
    let bytes = 0;
    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      const chunks = [];
      const decoder = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            /* ignore */
          }
          return { ok: false, error: `Payload exceeds the ${maxBytes}-byte cap.`, status: response.status, bytes };
        }
        chunks.push(value);
      }
      text = decoder.decode(concatChunks(chunks));
    } else {
      text = await response.text();
      bytes = new TextEncoder().encode(text).length;
      if (bytes > maxBytes) {
        return { ok: false, error: `Payload exceeds the ${maxBytes}-byte cap.`, status: response.status, bytes };
      }
    }

    const parsedJson = parsePeerJson(text, { maxBytes });
    if (!parsedJson.ok) return { ok: false, error: parsedJson.error, status: response.status, bytes };
    return { ok: true, data: parsedJson.data, bytes, status: response.status };
  } catch (err) {
    if (timedOut) return { ok: false, error: `Timed out after ${timeoutMs} ms.` };
    if (err && err.name === 'AbortError') return { ok: false, error: 'Fetch aborted.' };
    return { ok: false, error: err && err.message ? err.message : 'Network error.' };
  } finally {
    clearTimeout(timer);
  }
}
