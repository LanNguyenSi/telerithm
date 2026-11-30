// Pins the composite index behind the incident timeline keyset page
// (getIncidentTimeline filters incidentId, pages on (createdAt, id) and orders
// by createdAt, id). A schema change without a migration is already caught by
// the CI step that diffs the migrated database against schema.prisma; this
// test pins the index itself, in the schema and in exactly one migration.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const prismaDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../prisma");
const INDEX_NAME = "IncidentEvent_incidentId_createdAt_id_idx";

function incidentEventModel(): string {
  const schema = readFileSync(resolve(prismaDir, "schema.prisma"), "utf8");
  const match = /^model IncidentEvent \{[\s\S]*?^\}/m.exec(schema);
  if (!match) throw new Error("model IncidentEvent not found in schema.prisma");
  return match[0];
}

function migrationsCreatingIndex(): string[] {
  const dir = resolve(prismaDir, "migrations");
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => {
      const sql = readFileSync(resolve(dir, name, "migration.sql"), "utf8");
      return new RegExp(`CREATE\\s+INDEX\\s+"${INDEX_NAME}"\\s+ON\\s+"IncidentEvent"`).test(sql);
    });
}

describe("incident timeline index", () => {
  it("declares @@index([incidentId, createdAt, id]) on IncidentEvent", () => {
    expect(incidentEventModel()).toMatch(/^\s*@@index\(\[incidentId, createdAt, id\]\)\s*$/m);
  });

  it("keeps the single-column incidentId index next to it", () => {
    expect(incidentEventModel()).toMatch(/^\s*@@index\(\[incidentId\]\)\s*$/m);
  });

  it("is created by exactly one committed migration, on the three columns in order", () => {
    const names = migrationsCreatingIndex();
    expect(names).toHaveLength(1);
    const sql = readFileSync(resolve(prismaDir, "migrations", names[0]!, "migration.sql"), "utf8");
    expect(sql).toContain(
      `CREATE INDEX "${INDEX_NAME}" ON "IncidentEvent"("incidentId", "createdAt", "id");`,
    );
  });
});
