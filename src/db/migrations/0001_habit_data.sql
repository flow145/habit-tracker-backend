CREATE TABLE habit_data (
  user_id text PRIMARY KEY REFERENCES "user" (id) ON DELETE CASCADE,
  data jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
