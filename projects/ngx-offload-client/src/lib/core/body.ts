/*
 * Main-thread body encoding.
 *
 * `FormData` and `URLSearchParams` are not on the structured-clone serializable list, so posting
 * one to the worker throws `DataCloneError` and the request never starts. Both are encoded here,
 * before the request leaves the main thread, into a `Blob` — which does clone, and whose `type`
 * `fetch` uses as the `Content-Type`, boundary included.
 *
 * The encoding follows the `multipart/form-data` serializer in the HTML standard rather than
 * `new Response(body)`, because `Response` only recognises a `FormData` from its own realm: given
 * one from another (jsdom under Node, an iframe, a test double) it silently falls back to
 * stringifying it, which is the `"{}"`-shaped bug this exists to prevent.
 */

/** `Blob` lowercases its `type`, so this is written the way it will come back out. */
const URLENCODED_TYPE = 'application/x-www-form-urlencoded;charset=utf-8';

/**
 * Returns `body` unchanged unless it is a `FormData` or `URLSearchParams`, in which case it is
 * encoded into the bytes `fetch` would have sent.
 */
export function encodeBody(body: unknown): unknown {
  if (isUrlSearchParams(body)) {
    return new Blob([body.toString()], { type: URLENCODED_TYPE });
  }
  if (isFormData(body)) return encodeFormData(body);
  return body;
}

function encodeFormData(body: FormData): Blob {
  const boundary = randomBoundary();
  const parts: BlobPart[] = [];
  for (const [name, value] of body as unknown as Iterable<[string, string | File]>) {
    let header = `--${boundary}\r\nContent-Disposition: form-data; name="${escapeField(toCrlf(name))}"`;
    if (typeof value === 'string') {
      parts.push(`${header}\r\n\r\n`, toCrlf(value), '\r\n');
    } else {
      // `fetch` defaults a typeless part to application/octet-stream; do the same.
      header += `; filename="${escapeField(value.name)}"\r\n`;
      header += `Content-Type: ${value.type || 'application/octet-stream'}\r\n\r\n`;
      // The File is appended as-is: Blob construction does not read it, so a large upload is
      // never pulled into memory here.
      parts.push(header, value, '\r\n');
    }
  }
  parts.push(`--${boundary}--\r\n`);
  return new Blob(parts, { type: `multipart/form-data; boundary=${boundary}` });
}

/** The HTML serializer sends every line break in a name or text value as CRLF, as native FormData does. */
function toCrlf(value: string): string {
  return value.replace(/\r\n|\r|\n/g, '\r\n');
}

/** Field names and filenames carry no escape syntax, so these three characters are percent-encoded. */
function escapeField(value: string): string {
  return value.replace(/\r/g, '%0D').replace(/\n/g, '%0A').replace(/"/g, '%22');
}

/**
 * The boundary must not occur in any part; 24 random hex characters make that as unlikely as the
 * browsers' own boundaries do. `crypto` is preferred but not required — nothing here depends on
 * the boundary being unguessable, only on it being unique.
 *
 * It must also be lowercase. `fetch` takes the `Content-Type` from `blob.type`, and the `Blob`
 * constructor lowercases that, so a boundary with capitals would no longer match the one written
 * into the body and the server would find no parts at all.
 */
function randomBoundary(): string {
  const bytes = new Uint8Array(12);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `----ngxoffloadboundary${hex}`;
}

function isFormData(body: unknown): body is FormData {
  return typeof FormData !== 'undefined' && body instanceof FormData;
}

function isUrlSearchParams(body: unknown): body is URLSearchParams {
  return typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams;
}
