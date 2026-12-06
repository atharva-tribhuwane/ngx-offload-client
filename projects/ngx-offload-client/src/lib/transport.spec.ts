import { OffloadEvent, WorkerRequest } from './core/protocol';
import { createTransport } from './transport';

class FakeWorker extends EventTarget {
  static last: FakeWorker;
  readonly posted: unknown[] = [];
  readonly terminate = vi.fn();

  constructor() {
    super();
    FakeWorker.last = this;
  }

  postMessage(message: unknown) {
    this.posted.push(message);
  }
}

const request: WorkerRequest = {
  url: 'https://api.test/items',
  method: 'GET',
  headers: {},
  credentials: 'same-origin',
  responseType: 'json',
  cacheKey: 'GET https://api.test/items',
  ttl: null,
};

describe('WorkerTransport', () => {
  beforeEach(() => {
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('[1]')));
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('runs pending and later requests on the main thread when the worker fails to load', async () => {
    const transport = createTransport({ dbName: 'db', maxEntries: 0 });
    const pending: OffloadEvent[] = [];
    transport.send(request, (e) => pending.push(e));

    FakeWorker.last.dispatchEvent(new Event('error'));
    const later: OffloadEvent[] = [];
    transport.send(request, (e) => later.push(e));

    const fresh = [{ type: 'FRESH_DATA', payload: [1] }];
    await vi.waitFor(() => expect(later).toEqual(fresh));
    expect(pending).toEqual(fresh);
    expect(FakeWorker.last.terminate).toHaveBeenCalled();
    await expect(transport.clearCache()).resolves.toBeUndefined();
  });
});
