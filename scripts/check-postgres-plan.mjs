#!/usr/bin/env node

import { readFile } from 'node:fs/promises';

const planPath = process.argv[2];
const planJson = planPath ? await readFile(planPath, 'utf8') : await readStdin();

let plan;
try {
  plan = JSON.parse(planJson);
} catch (error) {
  console.error(`Invalid Terraform plan JSON: ${error.message}`);
  process.exit(2);
}

const primary = plan.resource_changes?.find(
  (change) => change.address === 'render_postgres.primary'
);

if (!primary) {
  console.error('Terraform plan does not include render_postgres.primary; refusing to approve it.');
  process.exit(2);
}

if (primary.change?.actions?.includes('delete')) {
  console.error(
    `Terraform plan would destroy render_postgres.primary (${primary.change.actions.join(', ')}).`
  );
  process.exit(1);
}

console.log(`Terraform plan preserves render_postgres.primary (${primary.change.actions.join(', ')}).`);

async function readStdin() {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  return input;
}
