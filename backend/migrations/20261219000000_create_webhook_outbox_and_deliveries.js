/**
 * Durable webhook outbox and bounded delivery history.
 *
 * @param {import('knex').Knex} knex
 */
export async function up(knex) {
  await knex.schema.createTable('webhook_outbox', (table) => {
    table.string('id').primary();
    table.string('webhook_id').notNullable();
    table.string('event_type').notNullable();
    table.json('event_data').notNullable();
    table.string('status').notNullable().defaultTo('pending');
    table.integer('attempts').notNullable().defaultTo(0);
    table.datetime('next_attempt_at').notNullable();
    table.datetime('lease_until').nullable();
    table.text('last_error').nullable();
    table.datetime('created_at').notNullable();
    table.datetime('updated_at').notNullable();
    table.index(['status', 'next_attempt_at'], 'webhook_outbox_due_idx');
    table.index(['webhook_id', 'created_at'], 'webhook_outbox_hook_idx');
  });

  await knex.schema.createTable('webhook_deliveries', (table) => {
    table.string('id').primary();
    table.string('outbox_id').notNullable();
    table.string('webhook_id').notNullable();
    table.string('url').notNullable();
    table.string('event_type').notNullable();
    table.integer('attempt').notNullable();
    table.string('status').notNullable();
    table.integer('status_code').nullable();
    table.text('response_body').nullable();
    table.text('error').nullable();
    table.string('failure_type').nullable();
    table.boolean('is_encrypted').notNullable().defaultTo(false);
    table.string('signature').nullable();
    table.integer('duration_ms').notNullable().defaultTo(0);
    table.json('event_data').notNullable();
    table.datetime('timestamp').notNullable();
    table.index(['webhook_id', 'timestamp'], 'webhook_deliveries_hook_time_idx');
    table.index(['outbox_id', 'attempt'], 'webhook_deliveries_outbox_idx');
  });
}

/**
 * @param {import('knex').Knex} knex
 */
export async function down(knex) {
  await knex.schema.dropTableIfExists('webhook_deliveries');
  await knex.schema.dropTableIfExists('webhook_outbox');
}
