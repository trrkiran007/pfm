'use client';

import { createPropSquareClient } from '@propsquare/contracts/client';
import { API_BASE, WEB_CLIENT_VERSION } from './client-info';

/**
 * RCT-08 / OQ-160 (I5 slice 8): the client of the public pages. No access token is attached (they work without sign-in) and no
 * refresh is attempted; the client-version headers are sent as on every request (API-05).
 */
export const publicApi = createPropSquareClient({
  baseUrl: API_BASE,
  clientVersion: WEB_CLIENT_VERSION,
  clientPlatform: 'web',
});
