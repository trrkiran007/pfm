# Receivables bucket policy (intended, not applied)

`receivables-bucket-policy.json` is the intended production bucket policy for the receivables documents (BIL-07, API-07,
CLAUDE.md section 11). It is an AWS-S3-dialect template:

- Its condition keys (`aws:SecureTransport`, `aws:PrincipalArn`, `s3:x-amz-server-side-encryption`) and its SSE-S3
  requirement are unverified on Akamai Object Storage (ADR-0009). The local store (SeaweedFS) also refuses SSE-S3.
- It must not be applied until OQ-109 is ruled by the owner: verify which conditions and encryption modes Akamai honours,
  then rewrite the policy for what it supports.
- Nothing here runs from a Claude Code session. Terraform, `apply` and any change to staging or production go through CI
  (CLAUDE.md section 15).

The placeholder `BUCKET_NAME` is substituted only by the reviewed Terraform change, never by hand.
