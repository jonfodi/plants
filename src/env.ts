export interface Env {
  DB: D1Database;

  /** The only Google account allowed to sign in, e.g. you@gmail.com. */
  OWNER_EMAIL: string;
  BUSINESS_NAME?: string;
  GOOGLE_CLIENT_ID: string;
  /** Secret. */
  GOOGLE_CLIENT_SECRET: string;
  /** Secret. Random string of at least 32 characters; keys for encryption and signing are derived from it. */
  APP_SECRET: string;
  /** Comma-separated hosts allowed as OAuth redirect targets for the Claude connector. Loopback is always allowed. */
  ALLOWED_REDIRECT_HOSTS?: string;
}
