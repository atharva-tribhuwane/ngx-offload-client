/** A single query parameter value. `Date` is serialized as an ISO 8601 string. */
export type OffloadParamValue = string | number | boolean | Date;

/**
 * Query parameters for a request. `null` and `undefined` values are left out entirely, so an
 * optional filter can be passed through without building the query string by hand. An array
 * repeats the key once per item (`{ tag: ['a', 'b'] }` becomes `tag=a&tag=b`).
 */
export type OffloadParams = Record<
  string,
  OffloadParamValue | readonly OffloadParamValue[] | null | undefined
>;

/**
 * Appends `params` to `url`, keeping any query string the URL already has.
 *
 * Keys are sorted so that two calls with the same parameters in a different order produce the same
 * URL, and therefore the same cache key.
 */
export function withParams(url: string, params: OffloadParams | undefined): string {
  if (!params) return url;

  const search = new URLSearchParams();
  for (const key of Object.keys(params).sort()) {
    const value = params[key];
    if (value === null || value === undefined) continue;
    const items = Array.isArray(value) ? value : [value as OffloadParamValue];
    for (const item of items) {
      if (item === null || item === undefined) continue;
      search.append(key, item instanceof Date ? item.toISOString() : String(item));
    }
  }

  const query = search.toString();
  if (query === '') return url;

  // The query goes before the fragment, which is never sent to the server.
  const hashAt = url.indexOf('#');
  const path = hashAt === -1 ? url : url.slice(0, hashAt);
  const hash = hashAt === -1 ? '' : url.slice(hashAt);
  return `${path}${path.includes('?') ? '&' : '?'}${query}${hash}`;
}
