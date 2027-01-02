/**
 * Persist administrative and retention-cleanup audit events.
 *
 * @param {import('knex').Knex} knex
 */
export async function up(knex) {
  if (await knex.schema.hasTable('audit_logs')) return;

  await knex.schema.createTable('audit_logs', (table) => {
    table.string('id').primary();
    table.string('action').notNullable();
    table.string('userId').nullable();
    table.timestamp('timestamp').notNullable().defaultTo(knex.fn.now());
    table.json('details').nullable();
    table.string('ip').nullable();
    table.string('userAgent').nullable();
    table.string('requestId').nullable();
    table.index(['action', 'timestamp']);
  });
}

/**
 * @param {import('knex').Knex} knex
 */
export async function down(knex) {
  await knex.schema.dropTableIfExists('audit_logs');
}
