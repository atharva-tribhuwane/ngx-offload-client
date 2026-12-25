import { withParams } from './params';

describe('withParams', () => {
  it('returns the url untouched when there is nothing to append', () => {
    expect(withParams('/items', undefined)).toBe('/items');
    expect(withParams('/items', {})).toBe('/items');
    expect(withParams('/items', { page: null, q: undefined })).toBe('/items');
  });

  it('sorts keys so equivalent parameters produce the same cache key', () => {
    expect(withParams('/items', { page: 2, q: 'shoes' })).toBe(
      withParams('/items', { q: 'shoes', page: 2 }),
    );
    expect(withParams('/items', { q: 'shoes', page: 2 })).toBe('/items?page=2&q=shoes');
  });

  it('encodes values and repeats a key for each array item', () => {
    expect(withParams('/items', { q: 'a & b', tag: ['new', 'sale'], active: true })).toBe(
      '/items?active=true&q=a+%26+b&tag=new&tag=sale',
    );
  });

  it('serializes dates as ISO 8601', () => {
    expect(withParams('/items', { since: new Date('2026-01-02T03:04:05.000Z') })).toBe(
      '/items?since=2026-01-02T03%3A04%3A05.000Z',
    );
  });

  it('keeps a query string the url already has', () => {
    expect(withParams('/items?page=1', { q: 'a' })).toBe('/items?page=1&q=a');
  });

  it('keeps the fragment last', () => {
    expect(withParams('/items#top', { q: 'a' })).toBe('/items?q=a#top');
  });

  it('skips empty slots in an array', () => {
    expect(withParams('/items', { tag: ['a', null, 'b'] as never })).toBe('/items?tag=a&tag=b');
  });
});
