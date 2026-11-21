/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // API-01: the web app talks to the public API only; no server-side data shortcuts.
};

export default nextConfig;
