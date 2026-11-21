-- 0007_identity_readonly_revoke (I1 review M3). Touches only the `identity` schema.
-- Reporting (ps_readonly) reads published rpt_* views only (CLAUDE.md §5). It must never read
-- password hashes, MFA secrets, OTP/refresh/invitation token hashes or invitation targets.
REVOKE ALL ON ALL TABLES IN SCHEMA identity FROM ps_readonly;
ALTER DEFAULT PRIVILEGES FOR ROLE ps_migrator IN SCHEMA identity REVOKE SELECT ON TABLES FROM ps_readonly;
