# LeadLens IAM: identity, security and admin controls

_Added 2026-12-18 · Cloudflare Pages Functions + D1 · $0/month_

## 1. Audit of what existed (before this change)
| Area | Found | Decision |
|---|---|---|
| Users | `users` table, roles `admin` (exactly one, DB unique index) and `ism`; Admin creates ISMs with a temporary password | **Kept.** `role` still decides lead data access (Admin sees all leads, everyone else only their own). IAM roles are added on top in a new `iam_role` column. |
| Passwords | PBKDF2-SHA256, 100k iterations (WebCrypto), 10-char minimum | **Kept the hash format** so the 9 live passwords keep working. Minimum raised to 12 for new passwords. |
| Sessions | Random token, SHA-256 stored in D1, sent as `Authorization: Bearer` from `sessionStorage` | Now an **HttpOnly, Secure, SameSite=Strict cookie** (`__Host-ll_session`) plus an anti-forgery header. Bearer still accepted for API clients/tests. |
| Lockout | 5 failures / 15 min per email | Extended: per-IP limit, progressive delay, CAPTCHA, timed account lock. |
| Audit | `audit_logs` table written by the API, editable by SQL | Now **append-only at DB level** (triggers) and every row is HMAC-signed. |
| Gaps found | No MFA, no email verification, no self sign-up, no session list/revoke, token in sessionStorage (XSS-readable), no CSP, audit rows could be altered | All addressed below. |

## 2. Architecture & database changes
- Migration `cloudflare/migrations/0001_iam.sql` is **additive only**: new columns on `users`, `sessions`, `audit_logs`; new tables `roles`, `mfa_authenticators` (TOTP now, WebAuthn columns ready), `recovery_codes`, `trusted_devices`, `login_history`, `auth_tokens` (verify/reset/invite/email change), `status_history`, `admin_notes`, `deletion_requests`, `email_outbox`, `user_avatars`. No lead, call or user row is deleted. `mobile` and `country` are nullable everywhere; `email` and `user_code` are unique.
- Existing users: marked email-verified, keep their status, get a User ID (`LL-XXXXXXXX`), Admin becomes Super Admin, ISMs become Standard Users. **All current sessions end** (everyone signs in once more) and the Super Admin sets up an authenticator at that sign-in.
- Code: `cloudflare/src/auth.ts` (sessions, permissions, enforcement), `src/iam/*` (crypto, email, policy, model), `src/routes/iam_auth.ts`, `iam_account.ts`, `iam_admin.ts`. Frontend: `pages/Auth.tsx`, `Account.tsx`, `Iam.tsx`, `components/Reauth.tsx`.

## 3. Features
- **Sign-up**: first/last name, email, password + confirm, Terms + Privacy acceptance; optional mobile, country (profile picture later in My Account). Mandatory email verification (single-use link, 24 h), then Pending Approval (configurable) → Active. Duplicate emails get the same public answer and no second account. Registration IP/device/time recorded.
- **Statuses**: pending verification, pending approval, active, temporarily locked, blocked, suspended, deactivated, deletion requested, deleted.
- **Sign-in** with email or User ID → password → 6-digit authenticator code (Google/Microsoft Authenticator or any TOTP app) → status/permission checks → new session. Mandatory MFA for anyone with user/role/security/settings management; policy `iam_mfa_policy = "all"` extends it to everyone. QR enrolment, 10 single-use recovery codes, replay protection (each 30-s step is accepted once), device replacement, admin MFA reset after identity check, "lost phone" request, optional "remember this device" (regular users only).
- **Recovery**: forgot password (30-min single-use link), reset signs out all devices and forgets remembered devices, admin-triggered reset links and forced password change. Admins never see or set passwords, TOTP secrets or recovery codes.
- **My Account**: profile + User ID + completion, optional fields editable/clearable, picture (PNG/JPEG/WebP ≤200 KB), email change (confirmed on the new address, old address notified), password change, authenticator setup/replace/disable (if allowed), new recovery codes, sessions and remembered devices with sign-out, sign-in history, security notifications, data download (JSON), deletion request.
- **Admin console**: dashboard counts; user table with search, filters, sorting, pagination, CSV export (needs `export`, audited, formula-injection safe); invite users (they set their own password); edit profile/expiry; approve/reject, activate, deactivate, block/unblock, suspend/reinstate, unlock; reset password/force change; reset MFA; end sessions; change role and individual permissions; internal notes; login/security/status history; soft delete → restore within 30 days → automatic anonymisation.
- **Roles**: Super Admin, Admin, Manager, Moderator, Standard User, Read-only User + custom roles; permissions View, Create, Edit, Delete, Approve, Export, Manage Users, Manage Roles, Manage Security, Manage Settings. Read-only users are blocked from every business-data write on the server.
- **Security Command Centre**: sign-in trend, alerts, locked accounts, MFA coverage, admins without MFA, active sessions, new devices, recent admin actions, pending approvals, deletion requests; date/user/event/severity filters. Email outbox (see §6).
- **Notifications** (in-app + email): registration, verification, new-device sign-in, lockout, password/MFA/email/mobile changes, recovery code use, status changes, role changes, deletion, session revocation. Mobile is never needed.

## 4. Security controls
| Control | How |
|---|---|
| Server-side authorisation | `currentUser()` on every protected route checks session, idle timeout (120 min), status, expiry, MFA policy, read-only rule; `can()`/rank checks on every admin route. No frontend-only checks. |
| Privilege escalation | Cannot act on self (status/role), on the Super Admin, or on equal/higher rank; can only grant roles below your rank and permissions you hold; only the Super Admin grants management permissions; role change signs the user out. |
| Last Super Admin | Exactly one by DB index; cannot be blocked, suspended, deactivated, deleted or demoted through any API. |
| Re-authentication | Password + code within 10 min for role changes, MFA reset/replace/disable, recovery codes, deletion/restore, custom roles. |
| Reason + audit | Every admin action needs a reason and is logged with actor, target, before/after, IP, device, outcome. |
| Sessions | 256-bit tokens, only SHA-256 stored; HttpOnly/Secure/SameSite=Strict cookie; new token at every sign-in (fixation-safe); absolute 8 h + idle 120 min; immediate revocation on block/suspend/deactivate/delete/password reset/role change. |
| CSRF / XSS / SQLi | SameSite=Strict + required `X-LeadLens` header; React escaping + strict CSP (`_headers`) + name/field validation; parameterised SQL only, sort columns from an allow-list. |
| Brute force | Per-identifier and per-IP limits, progressive delay, Turnstile CAPTCHA after 3 failures (when configured), account lock after 10 (30 min), MFA attempts limited per sign-in. |
| Account enumeration | Same public answer for unknown/known emails on sign-in, sign-up, forgot password, resend; dummy hash computed for unknown users. |
| Secrets at rest | TOTP secrets AES-256-GCM (key from `LEADLENS_SECRET_KEY`); recovery codes/tokens stored as SHA-256 only; D1 itself is encrypted at rest by Cloudflare. |
| Audit integrity | SQLite triggers make `audit_logs` append-only; HMAC-SHA256 per row shown as verified/tampered in the Audit Log. Passwords, codes, tokens and secrets are redacted. |
| Compromised passwords | Have I Been Pwned range API (k-anonymity, free, no key; fails open) + common-password list + name/email check. |
| Uploads | Avatar: data-URL allow-list, magic-byte check, 200 KB cap, served with `nosniff` + sandbox CSP, only to the owner or user managers. |
| Headers | HSTS, CSP, X-Frame-Options DENY, nosniff, Referrer-Policy, Permissions-Policy. Cloudflare serves HTTPS only. |

## 5. Tests (2026-12-18)
- `cloudflare/tests/test_iam.py`: **21 passed** against the real API + local D1: sign-up with/without optional fields, duplicate email, validation/XSS names, email verification (single use), admin MFA mandatory, User ID sign-in, wrong code, recovery code single use, TOTP replay, pending token ≠ session, generic errors, lockout, MFA policy, forgot/reset + session revocation, ordinary user blocked from 10 admin APIs, profile can't change role/status, IDOR on avatars, suspend → session dies, Super Admin protection, reauth requirement, read-only enforcement, list/filter/export, soft delete/restore/purge, invitation, Admin can't grant admin rights or touch Super Admin, session revoke scoped, cookie flags + CSRF header, password change, data export without secrets, deletion request, avatar validation, audit append-only + signatures + no secrets, encrypted TOTP secrets, SQL injection inputs, stats and security centre, security headers.
- Existing API suite against the same server: **56 passed, 16 skipped** (unchanged).
- Browser walk-through (Chromium): sign-up → email link → admin sign-in → QR enrolment → recovery codes → approve user → Security Centre → Audit Log → My Account → new user signs in without admin menu, session cookie not readable by scripts.
- Verified by reference: OWASP ASVS 4.0 V2 (authentication), V3 (sessions), V4 (access control), V7 (logging); NIST SP 800-63B (12+ char, breached-password check, no composition rules, TOTP as AAL2 authenticator, rate limiting).

## 6. Remaining risks / not done (honest list)
- **Argon2id not used.** The Workers free plan allows ~10 ms CPU and caps PBKDF2 at 100k iterations; Argon2id with OWASP parameters needs far more. PBKDF2-SHA256 is NIST-approved. Upgrade path: Workers Paid ($5/month) + rehash on next sign-in. Needs your approval.
- **Email delivery** needs a free provider account: Brevo (300/day) or Resend (100/day, needs your own domain). Until then emails wait in the **Email outbox** in Security Centre and the Super Admin forwards them (it contains one-time links: treat as sensitive).
- **CAPTCHA** activates only after you create a free Cloudflare Turnstile widget and set its keys.
- **Malware scanning** of pictures is not available for free; mitigated by strict type/size checks and sandboxed serving.
- **Database-level row policies**: D1 has no RLS; enforcement is in the single API layer (only it holds the D1 binding).
- **Two-person approval** for high-risk actions is not possible with one Super Admin; those actions require re-authentication + reason + audit instead. Super Admin transfer is not built.
- WebAuthn/passkeys: schema ready, not built. Scheduled purge runs when admins open the dashboard (Pages has no cron).
- Location is approximate (Cloudflare edge geo). Dependency scanning: run `npm audit` in CI (not added yet).

## 7. Production configuration (Cloudflare Pages project settings → Variables and secrets)
| Name | Type | Value |
|---|---|---|
| `LEADLENS_SECRET_KEY` | **Secret** (required) | 48+ random chars, e.g. `openssl rand -base64 48`. Losing it makes enrolled authenticators unreadable (users re-enrol). |
| `APP_URL` | Variable | `https://leadlens.pages.dev` |
| `EMAIL_PROVIDER`, `EMAIL_API_KEY`, `EMAIL_FROM` | Var / Secret / Var | optional: `brevo` or `resend` |
| `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET` | Var / Secret | optional, free Turnstile widget |
Settings in the app (Settings & Integrations): `iam_mfa_policy`, `iam_registration_open`, `iam_registration_requires_approval`, `iam_allowed_email_domains`, `iam_idle_timeout_minutes`, `iam_lockout_threshold`, `iam_lockout_minutes`, `iam_deletion_grace_days`, `iam_breached_password_check`.

### Deploy steps (needs your go-ahead; changes production)
1. Backup: `wrangler d1 export leadlens-v2 --remote --output=backup-before-iam.sql` (also D1 Time Travel keeps 30 days).
2. Set `LEADLENS_SECRET_KEY` (and `APP_URL`).
3. `wrangler d1 execute leadlens-v2 --remote --file=cloudflare/migrations/0001_iam.sql` (≈ 30 row writes + 9 user updates; well under the free daily limit).
4. Deploy the build as usual (docs/OPERATIONS.md). Everyone signs in again; the Super Admin scans the QR code and saves recovery codes.
Rollback: redeploy the previous build. The added columns/tables are ignored by the old code; the old login keeps working (sessions table keeps its old columns).

## 8. Backup & disaster recovery
D1 Time Travel (point-in-time restore, 30 days, free) + `wrangler d1 export` before every migration, kept in project files. Audit rows can't be edited, so restores are the only way they change; compare signatures after a restore. Keep `LEADLENS_SECRET_KEY` in a password manager: it is needed to read MFA secrets and verify audit signatures after a restore.

## 9. Administrator guide
- **Approve sign-ups**: Users & Access → filter "pending approval" (or Security Centre → Pending approvals) → open → Approve / Reject (reason required).
- **Invite someone**: Users & Access → Invite user. They get an email (or you forward it from the outbox) and set their own password.
- **Locked out user**: open the user → Unlock, or Reset password. Lost phone: verify identity (video call/in person) → Reset MFA → they enrol again at next sign-in.
- **Someone leaves**: Deactivate (reversible) or Delete account (restorable for 30 days, then anonymised; their lead history stays).
- **Suspicious activity**: Security Centre → alerts/events → open user → Sign out everywhere → Suspend/Block.
- **Give admin rights**: only the Super Admin; requires password + code. The new admin must set up MFA at next sign-in.
- Your own recovery codes: My Account → Security. Store them offline. If you lose your phone *and* codes, recovery needs database access (D1 console) — keep the codes safe.
