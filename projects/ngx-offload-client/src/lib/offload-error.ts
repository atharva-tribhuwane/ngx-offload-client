import { SerializedError } from './core/protocol';

export class OffloadError extends Error {
  /** HTTP status, or `undefined` for network, parse and worker failures. */
  readonly status?: number;
  readonly statusText?: string;
  /** Raw response body of a failed HTTP request. */
  readonly body?: string;

  constructor(error: SerializedError) {
    super(error.message);
    this.name = 'OffloadError';
    this.status = error.status;
    this.statusText = error.statusText;
    this.body = error.body;
  }
}
