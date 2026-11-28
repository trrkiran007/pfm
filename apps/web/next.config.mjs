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

/**
 * I5 slice 8 fix (owner ruling Q1, architect M1; PAY-01, OQ-101): the Razorpay Standard Checkout page only
 * (/app/my-billing/payments/{paymentId}/checkout, entered by a full page load so this policy is the document's) adds the origins
 * Razorpay documents for Standard Checkout (Razorpay docs: Payment Gateway > Web Integration > Standard Checkout, and its
 * Content Security Policy guidance): the checkout.js script from https://checkout.razorpay.com, the checkout frame from
 * https://api.razorpay.com, and its calls to https://api.razorpay.com and https://lumberjack.razorpay.com. Every other page keeps
 * the policy above. The real sandbox run with the owner's own test keys (OQ-101 launch gate) confirms the list.
 */
const RAZORPAY_SCRIPT = 'https://checkout.razorpay.com';
const RAZORPAY_FRAME = 'https://api.razorpay.com';
const RAZORPAY_CONNECT = 'https://api.razorpay.com https://lumberjack.razorpay.com';
const checkoutCsp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline' ${RAZORPAY_SCRIPT}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  `connect-src 'self' ${api}${storage ? ` ${storage}` : ''} ${RAZORPAY_CONNECT}`,
  `frame-src ${RAZORPAY_FRAME}`,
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
      // Later rules override earlier ones for the same header (Next.js): the checkout page's policy replaces the default.
      {
        source: '/app/my-billing/payments/:paymentId/checkout',
        headers: [{ key: 'Content-Security-Policy', value: checkoutCsp }],
      },
    ];
  },
};

export default nextConfig;
