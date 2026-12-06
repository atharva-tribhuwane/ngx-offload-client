/*
 * Public API Surface of ngx-offload-client
 */

export { provideOffloadClient, type OffloadClientConfig } from './lib/config';
export type { HttpMethod, ResponseType } from './lib/core/protocol';
export {
  OffloadClient,
  type OffloadRequest,
  type OffloadResource,
  type OffloadResourceOptions,
  type OffloadSource,
  type OffloadStatus,
} from './lib/offload-client';
export { OffloadError } from './lib/offload-error';
