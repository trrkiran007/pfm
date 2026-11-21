import createClient, { type Client, type ClientOptions } from 'openapi-fetch';
import { CLIENT_PLATFORM_HEADER, CLIENT_VERSION_HEADER } from '../common';
import type { paths } from '../generated/openapi';

export type { paths } from '../generated/openapi';

export interface PropSquareClientOptions extends Omit<ClientOptions, 'baseUrl'> {
  baseUrl: string;
  clientVersion: string;
  clientPlatform: 'web' | 'android' | 'ios' | 'desktop' | 'script';
  /** Returns the current access token, if any. Tokens go in the Authorization header (API-02). */
  getAccessToken?: () => string | undefined | Promise<string | undefined>;
}

/** Typed API client generated from the OpenAPI document (API-03). Works in browsers, React Native and Node. */
export function createPropSquareClient(opts: PropSquareClientOptions): Client<paths> {
  const { baseUrl, clientVersion, clientPlatform, getAccessToken, headers, ...rest } = opts;
  const client = createClient<paths>({
    baseUrl,
    headers: {
      ...(headers as Record<string, string> | undefined),
      [CLIENT_VERSION_HEADER]: clientVersion,
      [CLIENT_PLATFORM_HEADER]: clientPlatform,
    },
    ...rest,
  });
  if (getAccessToken) {
    client.use({
      async onRequest({ request }) {
        const token = await getAccessToken();
        if (token) request.headers.set('authorization', `Bearer ${token}`);
        return request;
      },
    });
  }
  return client;
}

export type PropSquareClient = Client<paths>;

type JsonOf<R> = R extends { content: { 'application/json': infer J } } ? J : never;

/** Success body type of an operation, from the generated OpenAPI types (200 or 201). */
export type ResponseOf<P extends keyof paths, M extends keyof paths[P]> = paths[P][M] extends { responses: infer Rs }
  ? Rs extends { 200: infer R }
    ? JsonOf<R>
    : Rs extends { 201: infer R }
      ? JsonOf<R>
      : never
  : never;
