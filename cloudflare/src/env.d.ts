interface Env {
  DB: D1Database;
  LEADLENS_SESSION_TTL_MINUTES?: string;
  LEADLENS_TEST_MODE?: string;
  /** Pages secret, >= 32 random chars: encrypts TOTP secrets and signs audit rows. */
  LEADLENS_SECRET_KEY?: string;
  /** Email: "brevo" | "resend" | unset (= outbox shown to the Super Admin). Key is a Pages secret. */
  EMAIL_PROVIDER?: string;
  EMAIL_API_KEY?: string;
  EMAIL_FROM?: string;
  /** Cloudflare Turnstile (free CAPTCHA). Site key is public; secret is a Pages secret. */
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET?: string;
  /** Public base URL for links in emails, e.g. https://leadlens.pages.dev */
  APP_URL?: string;
}
