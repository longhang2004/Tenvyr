import { MigrationInterface, QueryRunner } from "typeorm";

export class HarnessProjectMemory1722270031000 implements MigrationInterface {
  name = "HarnessProjectMemory1722270031000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE "harness_project_memory" (
        "workspaceId" uuid PRIMARY KEY REFERENCES "workspaces"("id") ON DELETE CASCADE,
        "scopeHash" varchar(64) NOT NULL,
        "summary" jsonb CHECK (jsonb_typeof("summary") = 'object' AND octet_length("summary"::text) <= 512)
      )`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "harness_project_memory"`);
  }
}
