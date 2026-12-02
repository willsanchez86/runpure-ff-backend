-- Platform connections and league data: the Sleeper read slice (planning spec
-- specs/ff-platform-integration-spec.md v1.5 §2, approved by the owner 2026-12-01; field mapping in its
-- Appendix A). ADR-0031 (tables by resource class), ADR-0038 (cache rows removed after a validated
-- response), ADR-0034 (disconnect keeps data), ADR-0035 (player IDs through player_source),
-- ADR-0029 (database-set timestamps), schema principles R1-R50 (no JSON, R9; R32 load rules).
-- Apply by hand (ADR-0011), once, in a UTC session, after sql/0001-0017.
--
-- BEFORE RUNNING
--   1. Stop the scheduler (ALTER TABLE job_run commits implicitly).
--   2. The team table should hold the current season's team codes: team_source is seeded for Sleeper's 32
--      defense codes from the codes `team` holds. The check below lists the codes the seed needs that `team`
--      lacks; it must return no rows (spec §2.2, PI-T06). On an empty database (CI, a fresh install) the
--      seed inserts nothing: run the seed statement again after the first teams load.
-- Adds 21 tables and one job_run kind. Deletes nothing.

SET time_zone = '+00:00';

SELECT seed.team_abbr AS missing_team_abbr
  FROM (SELECT 'ARI' AS team_abbr UNION ALL SELECT 'ATL' UNION ALL SELECT 'BAL' UNION ALL SELECT 'BUF'
        UNION ALL SELECT 'CAR' UNION ALL SELECT 'CHI' UNION ALL SELECT 'CIN' UNION ALL SELECT 'CLE'
        UNION ALL SELECT 'DAL' UNION ALL SELECT 'DEN' UNION ALL SELECT 'DET' UNION ALL SELECT 'GB'
        UNION ALL SELECT 'HOU' UNION ALL SELECT 'IND' UNION ALL SELECT 'JAX' UNION ALL SELECT 'KC'
        UNION ALL SELECT 'LA' UNION ALL SELECT 'LAC' UNION ALL SELECT 'LV' UNION ALL SELECT 'MIA'
        UNION ALL SELECT 'MIN' UNION ALL SELECT 'NE' UNION ALL SELECT 'NO' UNION ALL SELECT 'NYG'
        UNION ALL SELECT 'NYJ' UNION ALL SELECT 'PHI' UNION ALL SELECT 'PIT' UNION ALL SELECT 'SEA'
        UNION ALL SELECT 'SF' UNION ALL SELECT 'TB' UNION ALL SELECT 'TEN' UNION ALL SELECT 'WAS') AS seed
  LEFT JOIN team t ON t.team_abbr = seed.team_abbr
 WHERE t.team_abbr IS NULL;

-- job_run: the daily platform history job records its runs (spec §5.5). NOT NULL kept (spec §12.1 D1).
ALTER TABLE job_run MODIFY COLUMN kind ENUM('ingest','backfill','reconcile','platform_sync') NOT NULL;

-- ---------------------------------------------------------------- identity and connections

-- team_source: a team's code at one provider (Reference, mapping; same shape as player_source, ADR-0023).
CREATE TABLE team_source (
  team_abbr      VARCHAR(4)  CHARACTER SET ascii NOT NULL,
  source_code    VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  source_team_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  created_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (team_abbr, source_code),
  UNIQUE KEY uq_team_source_id (source_code, source_team_id),
  CONSTRAINT fk_team_source_team   FOREIGN KEY (team_abbr)   REFERENCES team (team_abbr)     ON DELETE CASCADE,
  CONSTRAINT fk_team_source_source FOREIGN KEY (source_code) REFERENCES source (source_code) ON DELETE RESTRICT
) ENGINE = InnoDB;

-- Sleeper's 32 current defense codes; identical to nflverse's current codes except the Rams (LAR -> LA).
-- Legacy abbreviations get no mapping (spec §2.2). Only codes `team` holds are inserted (see BEFORE RUNNING 2).
INSERT INTO team_source (team_abbr, source_code, source_team_id)
SELECT seed.team_abbr, 'sleeper', seed.source_team_id
  FROM (SELECT 'ARI' AS team_abbr, 'ARI' AS source_team_id UNION ALL SELECT 'ATL', 'ATL' UNION ALL SELECT 'BAL', 'BAL'
        UNION ALL SELECT 'BUF', 'BUF' UNION ALL SELECT 'CAR', 'CAR' UNION ALL SELECT 'CHI', 'CHI' UNION ALL SELECT 'CIN', 'CIN'
        UNION ALL SELECT 'CLE', 'CLE' UNION ALL SELECT 'DAL', 'DAL' UNION ALL SELECT 'DEN', 'DEN' UNION ALL SELECT 'DET', 'DET'
        UNION ALL SELECT 'GB', 'GB'   UNION ALL SELECT 'HOU', 'HOU' UNION ALL SELECT 'IND', 'IND' UNION ALL SELECT 'JAX', 'JAX'
        UNION ALL SELECT 'KC', 'KC'   UNION ALL SELECT 'LA', 'LAR'  UNION ALL SELECT 'LAC', 'LAC' UNION ALL SELECT 'LV', 'LV'
        UNION ALL SELECT 'MIA', 'MIA' UNION ALL SELECT 'MIN', 'MIN' UNION ALL SELECT 'NE', 'NE'   UNION ALL SELECT 'NO', 'NO'
        UNION ALL SELECT 'NYG', 'NYG' UNION ALL SELECT 'NYJ', 'NYJ' UNION ALL SELECT 'PHI', 'PHI' UNION ALL SELECT 'PIT', 'PIT'
        UNION ALL SELECT 'SEA', 'SEA' UNION ALL SELECT 'SF', 'SF'   UNION ALL SELECT 'TB', 'TB'   UNION ALL SELECT 'TEN', 'TEN'
        UNION ALL SELECT 'WAS', 'WAS') AS seed
  JOIN team t ON t.team_abbr = seed.team_abbr;

-- platform_user: one row per platform account (PERSIST); display name stored once (R11).
CREATE TABLE platform_user (
  source_code    VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  source_user_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  username       VARCHAR(64) NULL,
  display_name   VARCHAR(64) NULL,
  created_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (source_code, source_user_id),
  CONSTRAINT fk_platform_user_source FOREIGN KEY (source_code) REFERENCES source (source_code) ON DELETE RESTRICT
) ENGINE = InnoDB;

-- platform_connection: an app account's link to a platform account (PERSIST). Written by explicit insert
-- and update, never ON DUPLICATE KEY UPDATE: it has two unique keys (R32; spec §2.3).
CREATE TABLE platform_connection (
  id               BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id          INT UNSIGNED NOT NULL,
  source_code      VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  source_user_id   VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  link_method      ENUM('username') NOT NULL,
  status           ENUM('active','inactive') NOT NULL,
  generation       INT UNSIGNED NOT NULL DEFAULT 1,
  connected_at     DATETIME(3) NOT NULL,
  disconnected_at  DATETIME(3) NULL,
  sync_attempt_at  DATETIME(3) NULL,
  sync_success_at  DATETIME(3) NULL,
  sync_error_at    DATETIME(3) NULL,
  sync_error_code  VARCHAR(24) CHARACTER SET ascii COLLATE ascii_bin NULL,
  sync_season      SMALLINT UNSIGNED NULL,
  created_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_platform_connection_account (user_id, source_code, source_user_id),
  KEY ix_platform_connection_platform_user (source_code, source_user_id, status),
  CONSTRAINT fk_platform_connection_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT fk_platform_connection_platform_user FOREIGN KEY (source_code, source_user_id)
    REFERENCES platform_user (source_code, source_user_id) ON DELETE RESTRICT,
  CONSTRAINT ck_platform_connection_disconnected CHECK ((status = 'inactive') = (disconnected_at IS NOT NULL))
) ENGINE = InnoDB;

-- platform_nfl_state: the platform's current season and week (CACHE, shared).
CREATE TABLE platform_nfl_state (
  source_code  VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  season       SMALLINT UNSIGNED NOT NULL,
  season_type  VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  week         TINYINT UNSIGNED NOT NULL,
  leg          TINYINT UNSIGNED NULL,
  display_week TINYINT UNSIGNED NULL,
  retrieved_at DATETIME(3) NOT NULL,
  attempt_at   DATETIME(3) NULL,
  error_at     DATETIME(3) NULL,
  error_code   VARCHAR(24) CHARACTER SET ascii COLLATE ascii_bin NULL,
  created_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (source_code),
  CONSTRAINT fk_platform_nfl_state_source FOREIGN KEY (source_code) REFERENCES source (source_code) ON DELETE RESTRICT
) ENGINE = InnoDB;

-- ---------------------------------------------------------------- leagues and membership

-- fantasy_league: one league, shared by every account that reaches it (PERSIST). 40 typed settings columns,
-- each NULL when not sent (Appendix A §A3); no JSON column (R9). Explicit insert and update only (R32).
-- previous_source_league_id has no foreign key: past seasons are never imported (recorded departure, R3/R31).
CREATE TABLE fantasy_league (
  id                        BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  source_code               VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  source_league_id          VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  season                    SMALLINT UNSIGNED NOT NULL,
  name                      VARCHAR(128) NOT NULL,
  status                    VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  season_type               VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NULL,
  total_rosters             TINYINT UNSIGNED NOT NULL,
  previous_source_league_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  -- season frame and format
  league_type               TINYINT UNSIGNED NULL,
  is_best_ball              BOOLEAN NULL,
  start_week                TINYINT UNSIGNED NULL,
  last_scored_week          TINYINT UNSIGNED NULL,
  league_average_match      TINYINT UNSIGNED NULL,
  playoff_week_start        TINYINT UNSIGNED NULL,
  playoff_teams             TINYINT UNSIGNED NULL,
  playoff_type              TINYINT UNSIGNED NULL,
  playoff_round_type        TINYINT UNSIGNED NULL,
  playoff_seed_type         TINYINT UNSIGNED NULL,
  -- roster and lineup rules
  reserve_slots             TINYINT UNSIGNED NULL,
  reserve_allows_out        BOOLEAN NULL,
  reserve_allows_doubtful   BOOLEAN NULL,
  reserve_allows_suspended  BOOLEAN NULL,
  reserve_allows_na         BOOLEAN NULL,
  reserve_allows_dnr        BOOLEAN NULL,
  reserve_allows_covid      BOOLEAN NULL,
  taxi_slots                TINYINT UNSIGNED NULL,
  taxi_years                TINYINT UNSIGNED NULL,
  taxi_allows_veterans      BOOLEAN NULL,
  taxi_deadline_week        TINYINT UNSIGNED NULL,
  bench_lock                BOOLEAN NULL,
  capacity_override         TINYINT UNSIGNED NULL,
  -- adds and waivers
  adds_disabled             BOOLEAN NULL,
  offseason_adds_allowed    BOOLEAN NULL,
  waiver_type               TINYINT UNSIGNED NULL,
  waiver_budget             MEDIUMINT UNSIGNED NULL,
  waiver_bid_min            MEDIUMINT UNSIGNED NULL,
  waiver_clear_days         TINYINT UNSIGNED NULL,
  waiver_day_of_week        TINYINT UNSIGNED NULL,
  daily_waivers             BOOLEAN NULL,
  daily_waivers_hour        TINYINT UNSIGNED NULL,
  daily_waivers_days_code   INT UNSIGNED NULL,
  daily_waivers_last_ran    SMALLINT UNSIGNED NULL,
  -- trades
  trade_deadline_week       TINYINT UNSIGNED NULL,
  trades_disabled           BOOLEAN NULL,
  trade_review_days         TINYINT UNSIGNED NULL,
  veto_votes_needed         TINYINT UNSIGNED NULL,
  veto_auto_poll            BOOLEAN NULL,
  pick_trading_allowed      BOOLEAN NULL,
  created_at                DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at                DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_fantasy_league_source (source_code, source_league_id),
  UNIQUE KEY uq_fantasy_league_platform (id, source_code),
  CONSTRAINT fk_fantasy_league_source FOREIGN KEY (source_code) REFERENCES source (source_code) ON DELETE RESTRICT
) ENGINE = InnoDB;

-- platform_user_league: which leagues discovery returned for a platform user (PERSIST); left_at when it stops.
CREATE TABLE platform_user_league (
  source_code    VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  source_user_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  league_id      BIGINT UNSIGNED NOT NULL,
  left_at        DATETIME(3) NULL,
  created_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (source_code, source_user_id, league_id),
  KEY ix_platform_user_league_league (league_id),
  CONSTRAINT fk_platform_user_league_platform_user FOREIGN KEY (source_code, source_user_id)
    REFERENCES platform_user (source_code, source_user_id) ON DELETE RESTRICT,
  CONSTRAINT fk_platform_user_league_league FOREIGN KEY (league_id, source_code)
    REFERENCES fantasy_league (id, source_code) ON DELETE CASCADE
) ENGINE = InnoDB;

-- fantasy_league_scoring_rule: every scoring key as sent (PERSIST, current; Appendix A §A4). points NULL =
-- the key was sent without a value.
CREATE TABLE fantasy_league_scoring_rule (
  league_id  BIGINT UNSIGNED NOT NULL,
  stat_key   VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  points     DECIMAL(12,4) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (league_id, stat_key),
  CONSTRAINT fk_fantasy_league_scoring_rule_league FOREIGN KEY (league_id) REFERENCES fantasy_league (id) ON DELETE CASCADE
) ENGINE = InnoDB;

-- fantasy_league_position: every lineup position, in order (PERSIST, current; Appendix A §A5).
CREATE TABLE fantasy_league_position (
  league_id  BIGINT UNSIGNED NOT NULL,
  slot_index TINYINT UNSIGNED NOT NULL,
  slot_code  VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (league_id, slot_index),
  CONSTRAINT fk_fantasy_league_position_league FOREIGN KEY (league_id) REFERENCES fantasy_league (id) ON DELETE CASCADE
) ENGINE = InnoDB;

-- fantasy_league_member: a platform user's membership of a league (PERSIST); kept with left_at when they leave.
CREATE TABLE fantasy_league_member (
  league_id       BIGINT UNSIGNED NOT NULL,
  source_code     VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  source_user_id  VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  team_name       VARCHAR(64) NULL,
  is_commissioner BOOLEAN NOT NULL,
  left_at         DATETIME(3) NULL,
  created_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (league_id, source_user_id),
  CONSTRAINT fk_fantasy_league_member_league FOREIGN KEY (league_id, source_code)
    REFERENCES fantasy_league (id, source_code) ON DELETE CASCADE,
  CONSTRAINT fk_fantasy_league_member_platform_user FOREIGN KEY (source_code, source_user_id)
    REFERENCES platform_user (source_code, source_user_id) ON DELETE RESTRICT
) ENGINE = InnoDB;

-- ---------------------------------------------------------------- teams and rosters

-- fantasy_team: one team, keyed by the platform's roster number (PERSIST, plus standings fields).
-- lists_supplied (owner, 2026-12-01; spec v1.5): 1 when the latest validated roster read listed the team with
-- every roster list supplied; 0 when a list was missing or the team was absent (spec §6.3).
CREATE TABLE fantasy_team (
  league_id            BIGINT UNSIGNED NOT NULL,
  roster_id            SMALLINT UNSIGNED NOT NULL,
  owner_source_user_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  wins                 SMALLINT UNSIGNED NULL,
  losses               SMALLINT UNSIGNED NULL,
  ties                 SMALLINT UNSIGNED NULL,
  points_for           DECIMAL(7,2) NULL,
  points_against       DECIMAL(7,2) NULL,
  waiver_position      SMALLINT UNSIGNED NULL,
  waiver_budget_used   MEDIUMINT UNSIGNED NULL,
  total_moves          SMALLINT UNSIGNED NULL,
  lists_supplied       BOOLEAN NOT NULL,
  created_at           DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at           DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (league_id, roster_id),
  CONSTRAINT fk_fantasy_team_league FOREIGN KEY (league_id) REFERENCES fantasy_league (id) ON DELETE CASCADE,
  CONSTRAINT fk_fantasy_team_owner FOREIGN KEY (league_id, owner_source_user_id)
    REFERENCES fantasy_league_member (league_id, source_user_id) ON DELETE RESTRICT
) ENGINE = InnoDB;

-- fantasy_team_co_owner: a team's co-managers (CACHE, reconciled with each roster read).
CREATE TABLE fantasy_team_co_owner (
  league_id      BIGINT UNSIGNED NOT NULL,
  roster_id      SMALLINT UNSIGNED NOT NULL,
  source_user_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  created_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (league_id, roster_id, source_user_id),
  CONSTRAINT fk_fantasy_team_co_owner_team FOREIGN KEY (league_id, roster_id)
    REFERENCES fantasy_team (league_id, roster_id) ON DELETE CASCADE,
  CONSTRAINT fk_fantasy_team_co_owner_member FOREIGN KEY (league_id, source_user_id)
    REFERENCES fantasy_league_member (league_id, source_user_id) ON DELETE RESTRICT
) ENGINE = InnoDB;

-- fantasy_roster_slot: one slot of a team's current roster (CACHE, reconciled per league). source_player_id
-- NULL = empty slot; gsis_id or team_abbr set when the ID resolved (ADR-0024, ADR-0035).
CREATE TABLE fantasy_roster_slot (
  league_id        BIGINT UNSIGNED NOT NULL,
  roster_id        SMALLINT UNSIGNED NOT NULL,
  slot_group       ENUM('starter','bench','reserve','taxi') NOT NULL,
  slot_index       TINYINT UNSIGNED NOT NULL,
  source_player_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  gsis_id          VARCHAR(10) CHARACTER SET ascii COLLATE ascii_bin NULL,
  team_abbr        VARCHAR(4)  CHARACTER SET ascii NULL,
  created_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (league_id, roster_id, slot_group, slot_index),
  CONSTRAINT fk_fantasy_roster_slot_team FOREIGN KEY (league_id, roster_id)
    REFERENCES fantasy_team (league_id, roster_id) ON DELETE CASCADE,
  CONSTRAINT fk_fantasy_roster_slot_player FOREIGN KEY (gsis_id) REFERENCES player (gsis_id) ON DELETE RESTRICT,
  CONSTRAINT fk_fantasy_roster_slot_team_defense FOREIGN KEY (team_abbr) REFERENCES team (team_abbr) ON DELETE RESTRICT,
  CONSTRAINT ck_fantasy_roster_slot_reference CHECK (
    (gsis_id IS NULL OR team_abbr IS NULL) AND (source_player_id IS NOT NULL OR (gsis_id IS NULL AND team_abbr IS NULL)))
) ENGINE = InnoDB;

-- ---------------------------------------------------------------- matchups

-- fantasy_matchup_team: one team's week (CACHE for the current week, PERSIST once final). Opponents are
-- derived by equal matchup_id (R39).
CREATE TABLE fantasy_matchup_team (
  league_id            BIGINT UNSIGNED NOT NULL,
  week                 TINYINT UNSIGNED NOT NULL,
  roster_id            SMALLINT UNSIGNED NOT NULL,
  matchup_id           SMALLINT UNSIGNED NULL,
  source_points        DECIMAL(6,2) NULL,
  source_custom_points DECIMAL(6,2) NULL,
  is_final             BOOLEAN NOT NULL,
  created_at           DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at           DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (league_id, week, roster_id),
  CONSTRAINT fk_fantasy_matchup_team_team FOREIGN KEY (league_id, roster_id)
    REFERENCES fantasy_team (league_id, roster_id) ON DELETE CASCADE
) ENGINE = InnoDB;

-- fantasy_matchup_slot: one starter or bench player of a team's week, with the platform's points.
CREATE TABLE fantasy_matchup_slot (
  league_id        BIGINT UNSIGNED NOT NULL,
  week             TINYINT UNSIGNED NOT NULL,
  roster_id        SMALLINT UNSIGNED NOT NULL,
  slot_group       ENUM('starter','bench') NOT NULL,
  slot_index       TINYINT UNSIGNED NOT NULL,
  source_player_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  gsis_id          VARCHAR(10) CHARACTER SET ascii COLLATE ascii_bin NULL,
  team_abbr        VARCHAR(4)  CHARACTER SET ascii NULL,
  source_points    DECIMAL(5,2) NULL,
  created_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (league_id, week, roster_id, slot_group, slot_index),
  CONSTRAINT fk_fantasy_matchup_slot_matchup_team FOREIGN KEY (league_id, week, roster_id)
    REFERENCES fantasy_matchup_team (league_id, week, roster_id) ON DELETE CASCADE,
  CONSTRAINT fk_fantasy_matchup_slot_player FOREIGN KEY (gsis_id) REFERENCES player (gsis_id) ON DELETE RESTRICT,
  CONSTRAINT fk_fantasy_matchup_slot_team_defense FOREIGN KEY (team_abbr) REFERENCES team (team_abbr) ON DELETE RESTRICT,
  CONSTRAINT ck_fantasy_matchup_slot_reference CHECK (
    (gsis_id IS NULL OR team_abbr IS NULL) AND (source_player_id IS NOT NULL OR (gsis_id IS NULL AND team_abbr IS NULL)))
) ENGINE = InnoDB;

-- ---------------------------------------------------------------- transactions

-- fantasy_transaction: one observed transaction (PERSIST, incremental); the platform key de-duplicates.
-- metadata and unlisted fields are excluded (Appendix A §A10).
CREATE TABLE fantasy_transaction (
  league_id                BIGINT UNSIGNED NOT NULL,
  source_transaction_id    VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  type                     VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  status                   VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  week                     TINYINT UNSIGNED NULL,
  source_created_at        DATETIME(3) NULL,
  source_status_updated_at DATETIME(3) NULL,
  creator_source_user_id   VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  waiver_bid               MEDIUMINT UNSIGNED NULL,
  created_at               DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at               DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (league_id, source_transaction_id),
  KEY ix_fantasy_transaction_week (league_id, week),
  CONSTRAINT fk_fantasy_transaction_league FOREIGN KEY (league_id) REFERENCES fantasy_league (id) ON DELETE CASCADE,
  CONSTRAINT fk_fantasy_transaction_creator FOREIGN KEY (league_id, creator_source_user_id)
    REFERENCES fantasy_league_member (league_id, source_user_id) ON DELETE RESTRICT
) ENGINE = InnoDB;

-- fantasy_transaction_roster: teams involved (party) and teams that agreed (consenter).
CREATE TABLE fantasy_transaction_roster (
  league_id             BIGINT UNSIGNED NOT NULL,
  source_transaction_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  roster_id             SMALLINT UNSIGNED NOT NULL,
  role                  ENUM('party','consenter') NOT NULL,
  created_at            DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at            DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (league_id, source_transaction_id, roster_id, role),
  CONSTRAINT fk_fantasy_transaction_roster_transaction FOREIGN KEY (league_id, source_transaction_id)
    REFERENCES fantasy_transaction (league_id, source_transaction_id) ON DELETE CASCADE,
  CONSTRAINT fk_fantasy_transaction_roster_team FOREIGN KEY (league_id, roster_id)
    REFERENCES fantasy_team (league_id, roster_id) ON DELETE RESTRICT
) ENGINE = InnoDB;

-- fantasy_transaction_player: players added or dropped, with the receiving or releasing team.
CREATE TABLE fantasy_transaction_player (
  league_id             BIGINT UNSIGNED NOT NULL,
  source_transaction_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  action                ENUM('add','drop') NOT NULL,
  source_player_id      VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  roster_id             SMALLINT UNSIGNED NOT NULL,
  gsis_id               VARCHAR(10) CHARACTER SET ascii COLLATE ascii_bin NULL,
  team_abbr             VARCHAR(4)  CHARACTER SET ascii NULL,
  created_at            DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at            DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (league_id, source_transaction_id, action, source_player_id),
  CONSTRAINT fk_fantasy_transaction_player_transaction FOREIGN KEY (league_id, source_transaction_id)
    REFERENCES fantasy_transaction (league_id, source_transaction_id) ON DELETE CASCADE,
  CONSTRAINT fk_fantasy_transaction_player_team FOREIGN KEY (league_id, roster_id)
    REFERENCES fantasy_team (league_id, roster_id) ON DELETE RESTRICT,
  CONSTRAINT fk_fantasy_transaction_player_player FOREIGN KEY (gsis_id) REFERENCES player (gsis_id) ON DELETE RESTRICT,
  CONSTRAINT fk_fantasy_transaction_player_team_defense FOREIGN KEY (team_abbr) REFERENCES team (team_abbr) ON DELETE RESTRICT,
  CONSTRAINT ck_fantasy_transaction_player_reference CHECK (gsis_id IS NULL OR team_abbr IS NULL)
) ENGINE = InnoDB;

-- fantasy_transaction_pick: traded draft picks.
CREATE TABLE fantasy_transaction_pick (
  league_id                BIGINT UNSIGNED NOT NULL,
  source_transaction_id    VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  pick_season              SMALLINT UNSIGNED NOT NULL,
  pick_round               TINYINT UNSIGNED NOT NULL,
  original_roster_id       SMALLINT UNSIGNED NOT NULL,
  previous_owner_roster_id SMALLINT UNSIGNED NULL,
  owner_roster_id          SMALLINT UNSIGNED NOT NULL,
  created_at               DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at               DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (league_id, source_transaction_id, pick_season, pick_round, original_roster_id),
  CONSTRAINT fk_fantasy_transaction_pick_transaction FOREIGN KEY (league_id, source_transaction_id)
    REFERENCES fantasy_transaction (league_id, source_transaction_id) ON DELETE CASCADE,
  CONSTRAINT fk_fantasy_transaction_pick_original_team FOREIGN KEY (league_id, original_roster_id)
    REFERENCES fantasy_team (league_id, roster_id) ON DELETE RESTRICT,
  CONSTRAINT fk_fantasy_transaction_pick_previous_team FOREIGN KEY (league_id, previous_owner_roster_id)
    REFERENCES fantasy_team (league_id, roster_id) ON DELETE RESTRICT,
  CONSTRAINT fk_fantasy_transaction_pick_owner_team FOREIGN KEY (league_id, owner_roster_id)
    REFERENCES fantasy_team (league_id, roster_id) ON DELETE RESTRICT
) ENGINE = InnoDB;

-- fantasy_transaction_budget: bidding budget traded between teams.
CREATE TABLE fantasy_transaction_budget (
  league_id             BIGINT UNSIGNED NOT NULL,
  source_transaction_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  sender_roster_id      SMALLINT UNSIGNED NOT NULL,
  receiver_roster_id    SMALLINT UNSIGNED NOT NULL,
  amount                MEDIUMINT UNSIGNED NOT NULL,
  created_at            DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at            DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (league_id, source_transaction_id, sender_roster_id, receiver_roster_id),
  CONSTRAINT fk_fantasy_transaction_budget_transaction FOREIGN KEY (league_id, source_transaction_id)
    REFERENCES fantasy_transaction (league_id, source_transaction_id) ON DELETE CASCADE,
  CONSTRAINT fk_fantasy_transaction_budget_sender_team FOREIGN KEY (league_id, sender_roster_id)
    REFERENCES fantasy_team (league_id, roster_id) ON DELETE RESTRICT,
  CONSTRAINT fk_fantasy_transaction_budget_receiver_team FOREIGN KEY (league_id, receiver_roster_id)
    REFERENCES fantasy_team (league_id, roster_id) ON DELETE RESTRICT,
  CONSTRAINT ck_fantasy_transaction_budget_parties CHECK (sender_roster_id <> receiver_roster_id)
) ENGINE = InnoDB;

-- ---------------------------------------------------------------- synchronization and capability metadata

-- fantasy_league_sync: per league, resource and week: attempts, successes, errors, cooldown, invalidation.
CREATE TABLE fantasy_league_sync (
  league_id            BIGINT UNSIGNED NOT NULL,
  resource             ENUM('settings','members','rosters','standings','matchups','transactions') NOT NULL,
  week                 TINYINT UNSIGNED NOT NULL DEFAULT 0,
  attempt_at           DATETIME(3) NULL,
  success_at           DATETIME(3) NULL,
  error_at             DATETIME(3) NULL,
  forced_at            DATETIME(3) NULL,
  error_code           VARCHAR(24) CHARACTER SET ascii COLLATE ascii_bin NULL,
  invalidation_version INT UNSIGNED NOT NULL DEFAULT 0,
  fresh_version        INT UNSIGNED NULL,
  created_at           DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at           DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (league_id, resource, week),
  CONSTRAINT fk_fantasy_league_sync_league FOREIGN KEY (league_id) REFERENCES fantasy_league (id) ON DELETE CASCADE
) ENGINE = InnoDB;

-- fantasy_league_capability: when an undocumented optional field was last looked for and last present (§6.4).
CREATE TABLE fantasy_league_capability (
  league_id   BIGINT UNSIGNED NOT NULL,
  capability  ENUM('player_scores','co_owners','taxi') NOT NULL,
  checked_at  DATETIME(3) NOT NULL,
  observed_at DATETIME(3) NULL,
  created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (league_id, capability),
  CONSTRAINT fk_fantasy_league_capability_league FOREIGN KEY (league_id) REFERENCES fantasy_league (id) ON DELETE CASCADE
) ENGINE = InnoDB;
