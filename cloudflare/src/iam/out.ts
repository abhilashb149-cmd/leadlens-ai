// Public shape of a user. Never includes password hashes, TOTP secrets or recovery codes.
import { Row, iso } from "../db";
import { permsOf } from "../auth";

export function userOut(u: Row) {
  const filled = [u.first_name, u.last_name, u.email, u.email_verified_at, u.mobile, u.country, u.has_avatar, u.mfa_enabled].filter(Boolean).length;
  return {
    id: u.id, user_code: u.user_code ?? null, email: u.email, full_name: u.full_name, first_name: u.first_name ?? null, last_name: u.last_name ?? null,
    mobile: u.mobile ?? null, country: u.country ?? null, designation: u.designation ?? null, role: u.role, iam_role: u.iam_role ?? (u.role === "admin" ? "super_admin" : "standard"),
    permissions: [...permsOf(u)], status: u.status ?? (u.is_active ? "active" : "deactivated"), is_active: !!u.is_active,
    sf_user_name: u.sf_user_name ?? null, last_login_at: iso(u.last_login_at), last_activity_at: iso(u.last_activity_at),
    must_change_password: !!u.must_change_password, mfa_enabled: !!u.mfa_enabled, email_verified: !!u.email_verified_at,
    pending_email: u.pending_email ?? null, has_avatar: !!u.has_avatar, created_at: iso(u.created_at),
    account_expires_at: iso(u.account_expires_at), prefs: u.prefs || {}, profile_completion: Math.round(filled / 8 * 100),
  };
}
export const USER_ROLE_SQL = "SELECT u.*, r.permissions AS r_perms, r.rank AS r_rank FROM users u LEFT JOIN roles r ON r.key = u.iam_role";
