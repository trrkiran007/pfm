/** API-05: what every client request names (X-Client-Version, X-Client-Platform) and the API origin set at build time. */
export const API_BASE = process.env.NEXT_PUBLIC_API_BASE_URL ?? 'http://localhost:3000';
export const WEB_CLIENT_VERSION = '0.1.0';
/** OQ-101 (I5 slice 8): the fake gateway's local checkout step, set only in local and test builds. */
export const FAKE_CHECKOUT_URL = process.env.NEXT_PUBLIC_FAKE_CHECKOUT_URL || undefined;
