/**
 * Migration: database-generated timestamps and keyset index for
 * time_window_events (issue #1259).
 *
 * - created_at / updated_at default to now() and are NOT NULL, so the
 *   database clock, not each app server's clock, orders events.
 *   TimeWindowService no longer sends created_at on insert.
 * - A composite index over (created_at, id) per filter backs the keyset
 *   pagination ORDER BY created_at, id. `id` is the existing identity column
 *   and is the monotonic tie-breaker for rows with equal timestamps.
 *
 * Idempotent on PostgreSQL. On SQLite (dev/test) the column defaults already
 * come from the create-table migration, so only the indexes are added.
 *
 * @param {import('knex').Knex} knex
 */
const INDEXES = [
  { name: 'twe_contract_window_created_id_idx', columns: ['contract_id', 'window_id', 'created_at', 'id'] },
  { name: 'twe_contract_created_id_idx', columns: ['contract_id', 'created_at', 'id'] },
  { name: 'twe_contract_type_created_id_idx', columns: ['contract_id', 'event_type', 'created_at', 'id'] },
];

export async function up(knex) {
  const isPg = knex.client.config.client === 'pg';

  if (isPg) {
    // Backfill any rows written without a timestamp before enforcing NOT NULL.
    await knex.raw('UPDATE time_window_events SET created_at = now() WHERE created_at IS NULL');
    await knex.raw('UPDATE time_window_events SET updated_at = created_at WHERE updated_at IS NULL');
    await knex.raw('ALTER TABLE time_window_events ALTER COLUMN created_at SET DEFAULT now()');
    await knex.raw('ALTER TABLE time_window_events ALTER COLUMN created_at SET NOT NULL');
    await knex.raw('ALTER TABLE time_window_events ALTER COLUMN updated_at SET DEFAULT now()');
    await knex.raw('ALTER TABLE time_window_events ALTER COLUMN updated_at SET NOT NULL');

    for (const { name, columns } of INDEXES) {
      await knex.raw(`CREATE INDEX IF NOT EXISTS ?? ON time_window_events (${columns.map(() => '??').join(', ')})`, [name, ...columns]);
    }
    return;
  }

  await knex.schema.alterTable('time_window_events', (table) => {
    for (const { name, columns } of INDEXES) table.index(columns, name);
  });
}

/**
 * @param {import('knex').Knex} knex
 */
export async function down(knex) {
  const isPg = knex.client.config.client === 'pg';

  if (isPg) {
    for (const { name } of INDEXES) {
      await knex.raw('DROP INDEX IF EXISTS ??', [name]);
    }
    // Defaults are left in place: the create-table migration already set them.
    return;
  }

  await knex.schema.alterTable('time_window_events', (table) => {
    for (const { name, columns } of INDEXES) table.dropIndex(columns, name);
  });
}
