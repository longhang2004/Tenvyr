import type { MigrationInterface, QueryRunner } from "typeorm";

export class CodexSessions1722270027000 implements MigrationInterface {
  name = "CodexSessions1722270027000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "coordination_runs"
        ADD COLUMN IF NOT EXISTS "codexSessions" jsonb
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "coordination_runs"
        DROP COLUMN IF EXISTS "codexSessions"
    `);
  }
}
