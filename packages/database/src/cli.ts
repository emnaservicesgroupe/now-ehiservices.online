import { Client } from "pg";
import { migrate } from "./migrate";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is required (migrator role, not the application role).");
  process.exit(1);
}

const client = new Client({ connectionString: url });
await client.connect();
try {
  const { applied, skipped } = await migrate(client);
  console.log(`applied: ${applied.length ? applied.join(", ") : "none"}; already applied: ${skipped.length}`);
} finally {
  await client.end();
}
