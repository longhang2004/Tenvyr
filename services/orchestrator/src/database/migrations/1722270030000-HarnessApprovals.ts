import { MigrationInterface, QueryRunner } from "typeorm";

export class HarnessApprovals1722270030000 implements MigrationInterface {
  name = "HarnessApprovals1722270030000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "harness_tool_calls"
        DROP CONSTRAINT "harness_tool_calls_status_check",
        ADD CONSTRAINT "harness_tool_calls_status_check" CHECK ("status" IN ('CLAIMED', 'COMPLETED', 'DENIED', 'FAILED', 'UNCERTAIN', 'WAITING'))`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`UPDATE "harness_tool_calls" SET status='DENIED', result=NULL WHERE status='WAITING'`);
    await queryRunner.query(`ALTER TABLE "harness_tool_calls"
        DROP CONSTRAINT "harness_tool_calls_status_check",
        ADD CONSTRAINT "harness_tool_calls_status_check" CHECK ("status" IN ('CLAIMED', 'COMPLETED', 'DENIED', 'FAILED', 'UNCERTAIN'))`);
  }
}
