CREATE TABLE otp_resend_cooldown (
  email text NOT NULL,
  type text NOT NULL,
  available_at timestamptz NOT NULL,
  PRIMARY KEY (email, type)
);

CREATE INDEX otp_resend_cooldown_available_at_idx ON otp_resend_cooldown (available_at);
