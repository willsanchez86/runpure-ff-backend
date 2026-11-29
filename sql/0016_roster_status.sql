-- roster_status lookup: nflverse's own dictionary of roster status codes (owner, 2026-11-29).
-- Loaded by the pipeline from nflreadr's data-raw/dictionary_roster_status.csv; nothing in it is
-- written by hand. player.status gets a foreign key to it in 0017, which runs after the pipeline
-- has loaded the dictionary. `status` matches player.status's type exactly (the key requires it).
-- Apply by hand (ADR-0011), after 0015.

CREATE TABLE IF NOT EXISTS roster_status (
  status      VARCHAR(4)   NOT NULL,
  description VARCHAR(255) NOT NULL,
  created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (status)
) ENGINE = InnoDB;
