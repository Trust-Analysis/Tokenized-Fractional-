/**
 * Asset metadata is authoritative; name and symbol are optional projections.
 *
 * @param {import('knex').Knex} knex
 */
export async function up(knex) {
  await knex.schema.alterTable('assets', (table) => {
    table.string('name').nullable().alter();
    table.string('symbol').nullable().alter();
  });
}

/**
 * @param {import('knex').Knex} knex
 */
export async function down(knex) {
  const invalidRows = await knex('assets')
    .whereNull('name')
    .orWhereNull('symbol')
    .count({ count: '*' })
    .first();
  if (Number(invalidRows.count) > 0) {
    throw new Error('Cannot restore required asset name/symbol while nullable values exist');
  }
  await knex.schema.alterTable('assets', (table) => {
    table.string('name').notNullable().alter();
    table.string('symbol').notNullable().alter();
  });
}
