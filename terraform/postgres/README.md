# terraform/postgres — managed PostgreSQL on Render

Issues: [#796](https://github.com/Trust-Analysis/Tokenized-Fractional-/issues/796),
[#1307](https://github.com/Trust-Analysis/Tokenized-Fractional-/issues/1307),
[#1308](https://github.com/Trust-Analysis/Tokenized-Fractional-/issues/1308),
[#1309](https://github.com/Trust-Analysis/Tokenized-Fractional-/issues/1309)

Provisions the PostgreSQL instance the backend API connects to. Before this,
the database existed only as a `DATABASE_URL` in an environment: its plan,
region, version and availability were whatever the dashboard happened to say.
The module now requires an explicit plan and HA choice, and uses separate
development and production variable examples.

The backend services themselves stay in [`render.yaml`](../../render.yaml);
only the database is managed here, because it is the component whose loss is not
recoverable by a redeploy.

## Prerequisites

- Terraform ≥ 1.5
- A Render **API key** (Account Settings → API Keys) in `RENDER_API_KEY`
- The owning user/team ID (`usr-…` / `tea-…`) in `RENDER_OWNER_ID`

```bash
export RENDER_API_KEY=...
export RENDER_OWNER_ID=...
```

## Usage

```bash
cd terraform/postgres
cp terraform.prod.tfvars.example terraform.prod.tfvars   # or the dev example
```

Review the selected file, then:

```bash
terraform init
terraform plan -var-file=terraform.prod.tfvars
terraform apply
```

`terraform.prod.tfvars.example` selects a production-sized `pro_4gb` plan and
enables HA. `terraform.dev.tfvars.example` selects the small single-instance
development plan. Neither choice is silently supplied by a Terraform default.

Read the connection details (sensitive, so they are not shown by a plain
`terraform output`):

```bash
terraform output -json connection_info
```

Copy the **internal** connection string into `DATABASE_URL` for the backend
service in the Render dashboard, or reference the database from `render.yaml`
with `fromService`. It is injected as a secret, not committed.

## Adopting an existing database

Do **not** run `apply` against a database that already exists — Render would
create a second one. Import it into state first:

```bash
terraform import render_postgres.primary dpg-xxxxxxxxxxxxxxxxxxxx
terraform plan                 # expect no changes once imported
```

## Layout

| File | Purpose |
| --- | --- |
| `main.tf` | Provider pin, the `render_postgres` resource |
| `variables.tf` | Inputs and their safe defaults |
| `outputs.tf` | Resource ID and sensitive connection info |
| `terraform.dev.tfvars.example` | Development plan and single-instance settings |
| `terraform.prod.tfvars.example` | Production-sized plan and HA settings |

## Notes

- **Region matters.** It must match the backend services, or the app falls back
  to a public connection instead of Render's private network.
- **Backups and PITR are Render-managed.** The pinned `render-oss/render` 1.x
  `render_postgres` resource does not expose backup-retention or PITR-window
  arguments, so Terraform cannot set these values. Render applies the backup
  and recovery behavior associated with the selected database plan; check the
  current [Render PostgreSQL backups and recovery documentation](https://render.com/docs/postgresql-backups)
  before provisioning or changing a plan. The exact window is plan-dependent
  and is not an IaC guarantee.
- **Restore drill.** At least quarterly, use Render's documented PITR workflow
  to restore a production recovery point into a separate temporary database.
  Validate the schema and application-level read queries, record the recovery
  point, elapsed time and results in the operations log, then remove the
  temporary database after review. Never run the drill against the primary.
  The [backup verification workflow](../../.github/workflows/backup-verify.yml)
  separately restores the daily SQL backup into an ephemeral PostgreSQL
  service and validates that it is readable.
- **Single-instance recovery objective.** When HA is disabled, there is no
  automatic standby failover. The operational recovery-time objective is
  **24 hours**, measured from incident declaration to service restoration using
  a healthy instance or backup/PITR restore. This is a planning target, not a
  Render SLA; the actual recovery time depends on provider availability and
  restore duration. Do not use the single-instance development settings for
  production.
- **Preventing deletion.** The primary resource has
  `lifecycle.prevent_destroy = true`; Terraform refuses a plan that destroys or
  replaces it. An exceptional removal/replacement requires a reviewed change
  that temporarily removes this guard, written approval from the database
  owner, a verified backup/restore point and an approved maintenance window.
  Re-add the guard immediately after the operation. Do not bypass this control
  with an unreviewed `terraform destroy`.
- **CI plan check.** For a plan made with the correct state, check its JSON
  before applying:

  ```bash
  terraform plan -var-file=terraform.prod.tfvars -out=tfplan
  terraform show -json tfplan | node ../../scripts/check-postgres-plan.mjs
  ```

  The `postgres-plan-safety` CI workflow verifies the lifecycle guard and tests
  that the checker rejects a database-destroy plan. The module currently has no
  remote Terraform state, so CI does not independently refresh or plan against
  the live database; use the command above with the operator's current state
  before every production apply.
- **State is not configured for remote backends.** `terraform init` writes state
  locally. Before this is applied by more than one person, add a remote backend
  (see [docs/infrastructure.md](../../docs/infrastructure.md)) — otherwise two
  operators hold divergent state and the database can be recreated.
- The AWS WAF/API-Gateway configuration in the parent `terraform/` directory is
  a separate root module with a separate state file.
