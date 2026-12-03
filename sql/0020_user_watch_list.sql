-- One league-agnostic watch list per account: a player or a team defense per row (ADR-0046;
-- planning spec ff-watch-list-spec §2). Apply by hand after 0019 (ADR-0011).
-- MySQL allows repeated NULLs in a unique key, so each unique key applies only to its own kind.

CREATE TABLE user_watch_list (
  id         BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id    VARCHAR(50) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  gsis_id    VARCHAR(10) CHARACTER SET ascii COLLATE ascii_bin NULL,
  team_abbr  VARCHAR(4)  CHARACTER SET ascii NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_user_watch_list_player (user_id, gsis_id),
  UNIQUE KEY uq_user_watch_list_team (user_id, team_abbr),
  CONSTRAINT fk_user_watch_list_user   FOREIGN KEY (user_id)   REFERENCES users (user_id) ON DELETE CASCADE,
  CONSTRAINT fk_user_watch_list_player FOREIGN KEY (gsis_id)   REFERENCES player (gsis_id) ON DELETE RESTRICT,
  CONSTRAINT fk_user_watch_list_team   FOREIGN KEY (team_abbr) REFERENCES team (team_abbr) ON DELETE RESTRICT,
  CONSTRAINT ck_user_watch_list_one_reference CHECK ((gsis_id IS NULL) <> (team_abbr IS NULL))
) ENGINE = InnoDB;
