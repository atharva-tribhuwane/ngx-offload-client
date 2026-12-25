import { encodeBody } from './body';

/**
 * Parses an encoded body back with the platform's own multipart parser, which is the real check
 * that the framing is right. File parts are asserted on as text instead: under jsdom the parser
 * and the `File` constructor come from different realms and it refuses to build the entry.
 */
async function parse(blob: Blob): Promise<[string, FormDataEntryValue][]> {
  const parsed = await new Response(await blob.text(), {
    headers: { 'content-type': blob.type },
  }).formData();
  return Array.from(parsed.entries());
}

describe('encodeBody', () => {
  it('leaves bodies that can be posted as they are', () => {
    const blob = new Blob(['x']);
    const bytes = new Uint8Array([1, 2]);

    expect(encodeBody(undefined)).toBeUndefined();
    expect(encodeBody('raw')).toBe('raw');
    expect(encodeBody({ a: 1 })).toEqual({ a: 1 });
    expect(encodeBody(blob)).toBe(blob);
    expect(encodeBody(bytes)).toBe(bytes);
  });

  it('encodes URLSearchParams the way fetch would', async () => {
    const encoded = encodeBody(
      new URLSearchParams({ grant_type: 'refresh', scope: 'a b' }),
    ) as Blob;

    expect(encoded.type).toBe('application/x-www-form-urlencoded;charset=utf-8');
    expect(await encoded.text()).toBe('grant_type=refresh&scope=a+b');
  });

  it('encodes string fields as multipart/form-data', async () => {
    const body = new FormData();
    body.append('name', 'ada');
    body.append('tag', 'a');
    body.append('tag', 'b');

    const encoded = encodeBody(body) as Blob;

    expect(encoded.type).toMatch(
      /^multipart\/form-data; boundary=----ngxoffloadboundary[0-9a-f]{24}$/,
    );
    expect(await parse(encoded)).toEqual([
      ['name', 'ada'],
      ['tag', 'a'],
      ['tag', 'b'],
    ]);
  });

  it('sends line breaks in names and text values as CRLF, like native FormData', async () => {
    const body = new FormData();
    body.append('a\nb', 'one\ntwo\rthree\r\nfour');

    const text = await (encodeBody(body) as Blob).text();

    // The name is normalized, then escaped; the value is normalized and sent as-is.
    expect(text).toContain('name="a%0D%0Ab"\r\n\r\none\r\ntwo\r\nthree\r\nfour\r\n');
  });

  it('encodes file fields with their filename and content type', async () => {
    const body = new FormData();
    body.append('doc', new File(['contents'], 'report.txt', { type: 'text/plain' }));
    body.append('raw', new File(['bytes'], 'raw.bin'));

    const encoded = encodeBody(body) as Blob;
    const boundary = /boundary=(.+)$/.exec(encoded.type)![1];

    expect(await encoded.text()).toBe(
      `--${boundary}\r\n` +
        'Content-Disposition: form-data; name="doc"; filename="report.txt"\r\n' +
        'Content-Type: text/plain\r\n\r\n' +
        'contents\r\n' +
        `--${boundary}\r\n` +
        'Content-Disposition: form-data; name="raw"; filename="raw.bin"\r\n' +
        // A typeless part gets the same default fetch gives it.
        'Content-Type: application/octet-stream\r\n\r\n' +
        'bytes\r\n' +
        `--${boundary}--\r\n`,
    );
  });

  it('percent-encodes quotes and newlines in names and filenames', async () => {
    const body = new FormData();
    body.append('we"ird\r\nname', 'v');
    body.append('f', new File(['x'], 'a"b\nc.txt'));

    const text = await (encodeBody(body) as Blob).text();

    expect(text).toContain('name="we%22ird%0D%0Aname"');
    expect(text).toContain('filename="a%22b%0Ac.txt"');
  });

  it('gives every body its own boundary', () => {
    const first = (encodeBody(new FormData()) as Blob).type;
    const second = (encodeBody(new FormData()) as Blob).type;

    expect(first).not.toBe(second);
  });

  // FormData itself throws DataCloneError here in a browser; jsdom's does not, so only the
  // encoded body is asserted on.
  it('produces a body that survives structuredClone', () => {
    const body = new FormData();
    body.append('name', 'ada');
    body.append('doc', new File(['contents'], 'report.txt'));

    expect(() => structuredClone(encodeBody(body))).not.toThrow();
  });

  it('keeps the boundary lowercase, because Blob lowercases the type fetch sends', () => {
    const encoded = encodeBody(new FormData()) as Blob;
    const boundary = /boundary=(.+)$/.exec(encoded.type)![1];

    expect(boundary).toBe(boundary.toLowerCase());
  });
});
