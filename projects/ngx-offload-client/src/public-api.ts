/*
 * Public API Surface of ngx-offload-client
 */

export { provideOffloadClient, type OffloadClientConfig } from './lib/config';
export type { CacheMode, HttpMethod, ResponseType } from './lib/core/protocol';
export {
  OffloadClient,
  type OffloadRequest,
  type OffloadRequestOptions,
  type OffloadResource,
  type OffloadResourceOptions,
  type OffloadSource,
  type OffloadStatus,
  type OffloadUrlPrefix,
} from './lib/offload-client';
export { OffloadError } from './lib/offload-error';
export type { OffloadParams, OffloadParamValue } from './lib/params';
export type { OffloadRetry } from './lib/retry';
