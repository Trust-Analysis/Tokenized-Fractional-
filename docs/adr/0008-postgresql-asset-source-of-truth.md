# ADR-0008: PostgreSQL as the Asset Source of Truth

**Date:** 2026-12-21  
**Status:** Accepted

## Context

The backend documented `data.json` as the production asset store, but the
deployment already provisions PostgreSQL and includes an `assets` table
migration. Maintaining two stores allowed the API, jobs, and database to drift.

## Decision

The `assets` table is the only authoritative off-chain asset store. Production
uses PostgreSQL; development and tests use the configured Knex SQLite
connection. REST and GraphQL asset operations access persisted metadata through
the asset repository. Asset rows are keyed by Soroban `contract_id`; the JSON
`metadata` column preserves the API's extensible metadata shape, while selected
columns remain queryable projections.

Legacy asset JSON is not read at runtime. The one-off
`backend/scripts/import-assets.js` supports a dry-run by default and an
explicit `--apply` to upsert a supplied JSON file into the database. Operators
must back up the source and database, verify the preview, apply migrations, run
the import, and verify record counts before retiring the legacy file.

## Consequences

- Database transactions and unique contract IDs govern asset persistence.
- Production requires `DATABASE_URL`; local development/test retain SQLite.
- `data.json` is migration input only, not a second live store.
- Webhook delivery data remains an independent JSON store until separately
  migrated.
- Backups of production assets must include the database dump.

## Alternatives considered

- Keep JSON authoritative: rejected because the deployed database and asset
  migrations would remain a competing, misleading persistence path.
- Dual-write JSON and PostgreSQL: rejected because it retains drift and
  introduces partial-write failure modes.
