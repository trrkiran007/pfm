import { S3Client } from '@aws-sdk/client-s3';

/** The validated settings of an S3-compatible store (the S3_* environment, read through the config parsing). */
export interface S3ClientConfig {
  /** Omitted for AWS; set for the Compose object store and Akamai Object Storage (ADR-0009). Selects path-style addressing. */
  readonly endpoint?: string | undefined;
  readonly region: string;
  readonly accessKeyId?: string | undefined;
  readonly secretAccessKey?: string | undefined;
}

/**
 * I5 slice 0 fix F1 (CLAUDE.md sections 7 and 11): the one place that builds an S3 client. Every adapter (the receivables object
 * store, the tenancy upload signer) receives its client from here, so the endpoint, addressing style and credential rules are
 * validated once. A partly configured credential pair is refused rather than silently falling back to ambient AWS settings.
 */
export function createS3Client(cfg: S3ClientConfig): S3Client {
  const region = cfg.region.trim();
  if (region === '') throw new Error('S3 region is required');
  if (cfg.endpoint !== undefined && cfg.endpoint !== '') {
    let url: URL | undefined;
    try {
      url = new URL(cfg.endpoint);
    } catch {
      url = undefined;
    }
    if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:'))
      throw new Error('S3 endpoint must be an http(s) URL');
  }
  const hasKey = cfg.accessKeyId !== undefined && cfg.accessKeyId !== '';
  const hasSecret = cfg.secretAccessKey !== undefined && cfg.secretAccessKey !== '';
  if (hasKey !== hasSecret) throw new Error('S3 credentials need both an access key id and a secret access key');
  const endpoint = cfg.endpoint !== undefined && cfg.endpoint !== '' ? cfg.endpoint : undefined;
  return new S3Client({
    region,
    ...(endpoint ? { endpoint, forcePathStyle: true } : {}),
    ...(hasKey && hasSecret
      ? { credentials: { accessKeyId: cfg.accessKeyId as string, secretAccessKey: cfg.secretAccessKey as string } }
      : {}),
  });
}
