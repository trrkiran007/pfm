/** @type {import('next').NextConfig} */
const api = process.env.NEXT_PUBLIC_API_BASE_URL ?? 'http://localhost:3000';
// AMN-01 / API-07: amenity photos are POSTed straight to the signed object-storage link (set at build time).
const storage = process.env.NEXT_PUBLIC_OBJECT_STORAGE_ORIGIN ?? '';

// ADR-0013 / I1 review M10: the refresh token lives in origin storage, so script injection must be
// contained. Next.js hydration needs inline scripts; a nonce-based policy is tracked as a follow-up.
const csp = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  `connect-src 'self' ${api}${storage ? ` ${storage}` : ''}`,
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const nextConfig = {
  reactStrictMode: true,
  // I4 S8d: the browser journey builds into its own folder (PS_WEB_DIST_DIR), never over a developer's .next.
  distDir: process.env.PS_WEB_DIST_DIR || '.next',
  poweredByHeader: false,
  // API-01: the web app talks to the public API only; no server-side data shortcuts.
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'Content-Security-Policy', value: csp },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
        ],
      },
    ];
  },
};

export default nextConfig;
