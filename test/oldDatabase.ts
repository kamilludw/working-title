import { DatabaseSync } from 'node:sqlite'

/** Takes a database back to migration 24, as commit 6217ac8 left it, and changes it further. */
export const asBefore = (file: string, change: (db: DatabaseSync) => void) => {
  const db = new DatabaseSync(file)
  db.exec(`ALTER TABLE brought_in DROP COLUMN at; DROP TABLE set_aside; ALTER TABLE threads DROP COLUMN short; ALTER TABLE threads DROP COLUMN wholes; DROP TABLE runs; DROP TABLE never_rules; DROP TABLE lookouts; DROP TABLE second_answers; DROP TABLE reviewers; DROP TABLE seen_pull_requests; ALTER TABLE threads DROP COLUMN reviewOf; ALTER TABLE threads DROP COLUMN moves; DROP TABLE compared; DROP TABLE forks; DROP TABLE follow_ups; ALTER TABLE threads DROP COLUMN sharedSeen;
    ALTER TABLE threads DROP COLUMN upTo; ALTER TABLE threads DROP COLUMN away;
    ALTER TABLE threads DROP COLUMN copyOf;
    ALTER TABLE threads DROP COLUMN unreadFrom; ALTER TABLE threads DROP COLUMN asks;
    ALTER TABLE threads DROP COLUMN worked; ALTER TABLE care DROP COLUMN owedSince;
    ALTER TABLE schedules DROP COLUMN ranFor; ALTER TABLE schedules DROP COLUMN finishes;
    ALTER TABLE schedules DROP COLUMN tellsEach; ALTER TABLE schedules DROP COLUMN every;
    ALTER TABLE schedules DROP COLUMN last; ALTER TABLE schedules DROP COLUMN past; ALTER TABLE care DROP COLUMN going; ALTER TABLE care DROP COLUMN offer;
    ALTER TABLE threads DROP COLUMN isReview; ALTER TABLE projects DROP COLUMN bots; ALTER TABLE projects DROP COLUMN checkOffers;
    DELETE FROM settings WHERE key = 'halted'; DELETE FROM effect_sql_migrations WHERE migration_id > 24`)
  change(db)
  db.close()
}
