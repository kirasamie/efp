import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261229140326_session_billing",
  statements: [`ALTER TABLE \`session_v2\` ADD \`billing\` text;`],
}

export default migration
