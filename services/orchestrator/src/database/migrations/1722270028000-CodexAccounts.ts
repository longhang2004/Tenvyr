import type { MigrationInterface, QueryRunner } from "typeorm";

export class CodexAccounts1722270028000 implements MigrationInterface {
  name = "CodexAccounts1722270028000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "runtime_connections"
        ADD COLUMN IF NOT EXISTS "codexAccount" jsonb
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "runtime_connections"
        DROP COLUMN IF EXISTS "codexAccount"
    `);
  }
}
