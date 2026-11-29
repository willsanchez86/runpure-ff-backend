-- Foreign key player.status -> roster_status.status (owner, 2026-11-29): every stored roster
-- status code is one nflverse's dictionary defines. A players.csv row with a code the dictionary
-- doesn't define fails the players load until nflverse adds it (accepted by the owner).
--
-- On a database that already holds players, run this AFTER the pipeline has loaded roster_status
-- (npm run ingest -- --dataset roster_status). The check below lists any stored code the dictionary
-- lacks; if it returns rows, the ALTER fails and changes nothing. Apply by hand (ADR-0011).

SELECT p.status, COUNT(*) AS players
  FROM player p LEFT JOIN roster_status r ON r.status = p.status
 WHERE p.status IS NOT NULL AND r.status IS NULL
 GROUP BY p.status;

ALTER TABLE player
  ADD CONSTRAINT fk_player_status FOREIGN KEY (status) REFERENCES roster_status (status) ON DELETE RESTRICT;
