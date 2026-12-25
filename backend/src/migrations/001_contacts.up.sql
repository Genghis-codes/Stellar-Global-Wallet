-- Address book (contacts) synced from the web app. One row per contact,
-- scoped to the owning Stellar account; row-level security is applied by
-- ensureRlsPolicies (db.ts) together with the other user-scoped tables.
CREATE TABLE IF NOT EXISTS contacts (
  account    VARCHAR(56)  NOT NULL,
  id         VARCHAR(64)  NOT NULL,
  name       VARCHAR(64)  NOT NULL,
  address    VARCHAR(256) NOT NULL,
  memo_type  VARCHAR(8)   NOT NULL DEFAULT 'none'
             CHECK (memo_type IN ('none', 'text', 'id', 'hash')),
  memo       VARCHAR(64)  NOT NULL DEFAULT '',
  note       VARCHAR(280) NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  PRIMARY KEY (account, id)
);
