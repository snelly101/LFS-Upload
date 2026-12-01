-- Shared sending addresses ("send as"): an administrator lists the addresses and names the staff who
-- may use each one. A transfer sent this way reaches recipients from the shared address and shows its
-- name instead of the staff member's; the staff member is still the owner and is still in the audit log.

CREATE TABLE sender_identities (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         citext NOT NULL UNIQUE,
  display_name  text NOT NULL,
  enabled       boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  created_by    uuid REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE sender_identity_members (
  identity_id   uuid NOT NULL REFERENCES sender_identities(id) ON DELETE CASCADE,
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  added_at      timestamptz NOT NULL DEFAULT now(),
  added_by      uuid REFERENCES users(id) ON DELETE SET NULL,
  PRIMARY KEY (identity_id, user_id)
);
CREATE INDEX sender_identity_members_user ON sender_identity_members(user_id);

-- The address and name are copied onto the transfer when it is sent, so later edits to (or removal
-- of) the shared address never rewrite what recipients were shown.
ALTER TABLE transfers
  ADD COLUMN send_as_identity_id uuid REFERENCES sender_identities(id) ON DELETE SET NULL,
  ADD COLUMN send_as_email       citext,
  ADD COLUMN send_as_name        text;
