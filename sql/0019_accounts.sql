-- Accounts and sign-in (planning spec specs/ff-accounts-and-sign-in-spec.md v1.0 §3, approved by the owner
-- 2026-12-02). ADR-0041 (user_logins), ADR-0042 (the Firebase uid is the account ID), ADR-0043 (table names).
-- Apply by hand (ADR-0011), once, in a UTC session, after sql/0001-0018.
--
-- BEFORE RUNNING: stop the backend and take a backup. The old code can't run on the new tables; start the
-- new backend afterwards. Keeps every users, connection and league-link row. In MySQL Workbench, leave
-- "Stop Script Execution on Errors" on; don't run the mysql client with --force.
--
-- If it stops with "Check constraint 'ck_account_id_max_50_characters' is violated", a firebase_uid is longer
-- than 50 characters. Nothing has changed: correct that row, then run the whole file again.

SET time_zone = '+00:00';
-- MySQL 8.4's default modes, whatever the session started with: a value that doesn't fit is an error, never cut.
SET SESSION sql_mode = 'ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';

-- 0. Stop before any change if an account ID is too long. MySQL has no IF outside procedures, so the check is
-- an insert into a temporary table that only this session sees.
DROP TEMPORARY TABLE IF EXISTS account_id_check;
CREATE TEMPORARY TABLE account_id_check (
  firebase_uid VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  CONSTRAINT ck_account_id_max_50_characters CHECK (CHAR_LENGTH(firebase_uid) <= 50)
);
INSERT INTO account_id_check (firebase_uid) SELECT firebase_uid FROM users;
DROP TEMPORARY TABLE account_id_check;

-- 1. user_platforms.user_id becomes the Firebase uid (rows kept).
ALTER TABLE platform_connection
  ADD COLUMN firebase_user_id VARCHAR(50) CHARACTER SET ascii COLLATE ascii_bin NULL AFTER user_id;
UPDATE platform_connection c JOIN users u ON u.id = c.user_id SET c.firebase_user_id = u.firebase_uid;
ALTER TABLE platform_connection
  DROP FOREIGN KEY fk_platform_connection_user,
  DROP FOREIGN KEY fk_platform_connection_platform_user,
  DROP CHECK ck_platform_connection_disconnected,
  DROP INDEX uq_platform_connection_account,
  DROP COLUMN user_id;

-- 2. users: the Firebase uid is the primary key.
ALTER TABLE users
  MODIFY COLUMN id INT UNSIGNED NOT NULL,
  DROP PRIMARY KEY,
  DROP INDEX uq_users_firebase_uid;
ALTER TABLE users
  DROP COLUMN id,
  CHANGE COLUMN firebase_uid user_id VARCHAR(50) CHARACTER SET ascii COLLATE ascii_bin NOT NULL FIRST,
  MODIFY COLUMN created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD PRIMARY KEY (user_id);

-- 3. platform_connection -> user_platforms.
RENAME TABLE platform_connection TO user_platforms;
ALTER TABLE user_platforms
  CHANGE COLUMN firebase_user_id user_id VARCHAR(50) CHARACTER SET ascii COLLATE ascii_bin NOT NULL AFTER id,
  RENAME INDEX ix_platform_connection_platform_user TO ix_user_platforms_platform_user,
  ADD UNIQUE KEY uq_user_platforms_account (user_id, source_code, source_user_id),
  ADD CONSTRAINT fk_user_platforms_user FOREIGN KEY (user_id) REFERENCES users (user_id) ON DELETE CASCADE,
  ADD CONSTRAINT fk_user_platforms_platform_user FOREIGN KEY (source_code, source_user_id)
    REFERENCES platform_user (source_code, source_user_id) ON DELETE RESTRICT,
  ADD CONSTRAINT ck_user_platforms_disconnected CHECK ((status = 'inactive') = (disconnected_at IS NOT NULL));

-- 4. platform_user_league -> user_leagues (name only).
RENAME TABLE platform_user_league TO user_leagues;
ALTER TABLE user_leagues
  DROP FOREIGN KEY fk_platform_user_league_platform_user,
  DROP FOREIGN KEY fk_platform_user_league_league;
ALTER TABLE user_leagues
  RENAME INDEX ix_platform_user_league_league TO ix_user_leagues_league,
  ADD CONSTRAINT fk_user_leagues_platform_user FOREIGN KEY (source_code, source_user_id)
    REFERENCES platform_user (source_code, source_user_id) ON DELETE RESTRICT,
  ADD CONSTRAINT fk_user_leagues_league FOREIGN KEY (league_id, source_code)
    REFERENCES fantasy_league (id, source_code) ON DELETE CASCADE;

-- 5. user_logins: one row per sign-in.
CREATE TABLE user_logins (
  id           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id      VARCHAR(50) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  signed_in_at DATETIME NOT NULL,
  created_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_user_logins_sign_in (user_id, signed_in_at),
  CONSTRAINT fk_user_logins_user FOREIGN KEY (user_id) REFERENCES users (user_id) ON DELETE CASCADE
) ENGINE = InnoDB;
