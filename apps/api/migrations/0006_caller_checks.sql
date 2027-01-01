-- Caller verification: a member of staff texts a one-time code to a mobile number and checks the
-- code the caller reads back. It shows the caller is holding that phone right now; nothing more.

CREATE TABLE caller_checks (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id              uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- The full number is needed only while a code is live (to send a replacement). It is cleared the
  -- moment the check ends; afterwards only the masked form and a keyed hash (for rate limits) remain.
  phone_e164           text,
  phone_masked         text NOT NULL,
  phone_hmac           bytea NOT NULL,
  reference            text NOT NULL DEFAULT '',
  status               text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'verified', 'failed', 'expired', 'cancelled', 'send_failed')),
  -- The code itself is never stored: only HMAC(server key, check id : code).
  code_hash            bytea NOT NULL,
  attempts             integer NOT NULL DEFAULT 0,
  max_attempts         integer NOT NULL,
  sends                integer NOT NULL DEFAULT 0,
  last_sent_at         timestamptz,
  expires_at           timestamptz NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  finished_at          timestamptz,
  provider_message_id  text
);
CREATE INDEX caller_checks_user ON caller_checks(user_id, created_at DESC);
CREATE INDEX caller_checks_phone ON caller_checks(phone_hmac, created_at DESC);
CREATE INDEX caller_checks_created ON caller_checks(created_at);

-- Used when an administrator limits the feature to chosen people.
CREATE TABLE caller_check_members (
  user_id   uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  added_at  timestamptz NOT NULL DEFAULT now(),
  added_by  uuid REFERENCES users(id) ON DELETE SET NULL
);
