# ADR-0013: Authentication, sessions and tokens

- Status: Accepted
- Date: 2026-11-22

## Context

IAM-01 (mobile + OTP or email + password, one identity), IAM-07 (short access token, rotating
refresh, sign out everywhere, session list), API-02 (token auth independent of cookies, device list,
per-device sign-out), BR-ACC-03 (OTP limits) and NFR-07 (Argon2id, rate limits, lockout).

## Decision

- **Access token:** JWT signed with Ed25519 (EdDSA, `jose`), lifetime 15 minutes. Claims: `sub`
  (user id), `sid` (session id), `tid` (active tenant or absent), `pid` (active property or absent),
  `scp` (`tenant` | `platform`), `iat`, `exp`, `iss=propsquare.app`, `aud=propsquare-api`.
  Every request verifies the signature **and** that the session is active; grants are loaded from
  the database (ADR-0012). Keys come from the vault (`AUTH_JWT_PRIVATE_KEY`, PKCS8 PEM); `kid`
  supports rotation.
- **Refresh token:** 256-bit random, base64url, stored only as SHA-256. Rotated on every refresh;
  the previous token is marked `rotated`. Presenting a rotated or revoked token revokes the whole
  session family (`reuse_detected`) and is audited. Sliding expiry 30 days, absolute 90 days.
  Clients serialise refresh calls.
- **Sessions and devices:** one session per sign-in, bound to a device record (platform, app
  version, name). `GET /me/sessions`, `DELETE /me/sessions/{id}`, `POST /auth/logout-all`,
  `GET /me/devices`, `DELETE /me/devices/{id}` (revokes that device's sessions).
- **Context switching:** `POST /auth/context` validates that the user holds an active grant in the
  requested tenant/property, updates the session's context and returns a new access token; the
  refresh token is unchanged.
- **OTP:** 6 digits from a CSPRNG; code stored as HMAC-SHA-256 with a server pepper
  (`AUTH_OTP_PEPPER`); identifier stored as HMAC so challenges never hold a mobile or email in
  clear. Expiry 5 minutes, 5 attempts, 5 requests per hour per identifier (BR-ACC-03). Purposes:
  `login`, `verify_email`, `verify_mobile`, `password_reset`.
- **Passwords:** Argon2id (`@node-rs/argon2`, memory 19 MiB, iterations 2, parallelism 1), minimum
  length 10. 10 failures within 15 minutes lock password sign-in for 15 minutes; OTP sign-in stays
  available. Responses are uniform so they do not reveal whether an account exists.
- **2FA (IAM-08, flag `iam.mfa`):** TOTP (RFC 6238, SHA-1, 30 s, 6 digits) for staff; secret
  encrypted at rest; tenant setting `mfaRequiredForStaff`.
- **Rate limits:** Redis fixed window, 20 requests/minute/IP on `/auth/*`, 429 `RATE_LIMITED`.
- **Delivery:** `OtpSender` and `InvitationSender` ports with fakes until SMS (OQ-19) and
  Communications (I7) exist.

## Consequences

- Deactivation and sign-out take effect on the next request, at the cost of one indexed session
  read per request.
- No cookies: the web app keeps the access token in memory and the refresh token in storage scoped
  to the app origin; XSS hardening (CSP) is mandatory for the web client.

## Alternatives considered

- HS256 shared secret: rejected; asymmetric keys let other services verify without signing power.
- Stateless JWT without session check: rejected; cannot revoke at once (IAM-09).
- Third-party identity provider: rejected for MVP (BRD section 10).

## Related requirements

IAM-01, IAM-02, IAM-06, IAM-07, IAM-08, IAM-09, API-02, BR-ACC-03, NFR-06, NFR-07.
