// Ordered registry schema migrations; each version is applied once inside a locked transaction against the connection's search_path.

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Client, Pool, PoolClient } from "pg";

export interface RunRegistryMigrationsOptions {
  readonly now?: () => Date;
}

export async function runRegistryMigrations(
  target: Client | Pool,
  options: RunRegistryMigrationsOptions = {}
): Promise<readonly string[]> {
  const directory = defaultMigrationsDirectory();
  const now = options.now ?? (() => new Date());
  const versions = migrationVersions(directory);

  return withMigrationClient(target, async (client, markBroken) => {
    await client.query("BEGIN");
    try {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('zhixu_registry_migrations'))");
      await client.query(
        "CREATE TABLE IF NOT EXISTS zhixu_registry_migrations (version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL)"
      );

      const applied: string[] = [];
      for (const version of versions) {
        const existing = await client.query<{ version: string }>(
          "SELECT version FROM zhixu_registry_migrations WHERE version = $1",
          [version]
        );
        if (existing.rows.length > 0) {
          continue;
        }
        await client.query(readFileSync(join(directory, version), "utf8"));
        await client.query(
          "INSERT INTO zhixu_registry_migrations (version, applied_at) VALUES ($1, $2)",
          [version, now().toISOString()]
        );
        applied.push(version);
      }
      await client.query("COMMIT");
      return applied;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        markBroken();
      }
      throw error;
    }
  });
}

async function withMigrationClient<T>(
  target: Client | Pool,
  run: (client: Client | PoolClient, markBroken: () => void) => Promise<T>
): Promise<T> {
  if (isPool(target)) {
    const client = await target.connect();
    let broken = false;
    try {
      return await run(client, () => {
        broken = true;
      });
    } finally {
      client.release(broken);
    }
  }
  return run(target, () => {});
}

function isPool(target: Client | Pool): target is Pool {
  return "totalCount" in target && typeof target.connect === "function";
}

function migrationVersions(directory: string): readonly string[] {
  return readdirSync(directory)
    .filter((entry) => entry.endsWith(".sql"))
    .sort();
}

function defaultMigrationsDirectory(): string {
  return fileURLToPath(new URL("../../migrations", import.meta.url));
}
