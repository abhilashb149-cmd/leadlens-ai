# Security self-assessment (OWASP ASVS 4.0 Level 1, 2026-12-18)

A self-check by the developer, not an external audit.

| Area | Status | Notes |
|---|---|---|
| V2 Authentication | Pass | PBKDF2 password hashes; minimum length and common-password checks; TOTP MFA; phone approvals; lockout after repeated failures; generic error on sign-in |
| V3 Session management | Pass | HttpOnly, Secure, SameSite=Strict cookie; server-side sessions; sign-out and revoke-all; session expiry (8 hours by default) and idle timeout |
| V4 Access control | Pass | Every route checks the user; ISMs see only their leads; admin-only routes return 403; bulk, allocation, automations, backup and retention are admin only |
| V5 Validation | Pass | Central validator on every body; parameterised SQL only; Salesforce URLs normalised and restricted |
| V7 Errors and logging | Pass | One error shape, no stack traces; audit log signed and append-only; bulk, merge, review, backup, policy and rule changes are audited |
| V8 Data protection | Partly | Backups leave out password hashes, MFA secrets, tokens, sessions and keys; retention is policy only, nothing deleted automatically |
| V9 Communications | Pass | HTTPS only (Cloudflare); HSTS |
| V13 API | Pass | Anti-forgery header on every request; internal push endpoint needs a stored scheduler token compared in constant time |
| V14 Configuration | Partly | Secrets in Cloudflare secrets; no email provider yet; dependency audit by hand |

Open items
- No external penetration test.
- Browser end-to-end tests not run in this environment.
- Email delivery not configured, so verification and reset mails wait in the outbox.
