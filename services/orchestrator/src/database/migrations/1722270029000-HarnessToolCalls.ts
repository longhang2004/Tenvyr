import type { MigrationInterface, QueryRunner } from "typeorm";

export class HarnessToolCalls1722270029000 implements MigrationInterface {
  name = "HarnessToolCalls1722270029000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "harness_tool_calls" (
        "id" uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
        "stepAttemptId" uuid NOT NULL REFERENCES "step_attempts"("id") ON DELETE CASCADE,
        "callId" varchar(128) NOT NULL,
        "tool" varchar(64) NOT NULL,
        "schemaVersion" integer NOT NULL,
        "actionHash" varchar(64) NOT NULL,
        "role" varchar(32) NOT NULL,
        "workspaceExecutionId" uuid NOT NULL,
        "policyHash" varchar(64) NOT NULL,
        "decision" varchar(24) NOT NULL CHECK ("decision" IN ('ALLOW', 'DENY', 'REQUIRE_APPROVAL')),
        "status" varchar(24) NOT NULL CHECK ("status" IN ('CLAIMED', 'COMPLETED', 'DENIED', 'FAILED', 'UNCERTAIN')),
        "result" jsonb,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "UQ_harness_tool_call" UNIQUE ("stepAttemptId", "callId")
      )
    `);
    await queryRunner.query(
      `CREATE INDEX "IDX_harness_claimed_age" ON "harness_tool_calls" ("updatedAt") WHERE "status" = 'CLAIMED'`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "harness_tool_calls"`);
  }
}
