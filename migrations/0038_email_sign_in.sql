CREATE TABLE email_identities (
 email TEXT PRIMARY KEY NOT NULL,
 user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX users_email_case_insensitive ON users(lower(email)) WHERE email IS NOT NULL;

CREATE TABLE email_sign_in_challenges (
 browser_hash TEXT PRIMARY KEY NOT NULL,
 code_hash TEXT NOT NULL,
 email TEXT NOT NULL,
 expires_at TEXT NOT NULL,
 attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
 claim TEXT
);
CREATE INDEX email_sign_in_challenges_expiry ON email_sign_in_challenges(expires_at);
