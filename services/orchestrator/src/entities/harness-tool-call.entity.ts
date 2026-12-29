import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  Unique,
  UpdateDateColumn,
} from "typeorm";

@Entity("harness_tool_calls")
@Unique("UQ_harness_tool_call", ["stepAttemptId", "callId"])
@Index("IDX_harness_claimed_age", ["updatedAt"], {
  where: `"status" = 'CLAIMED'`,
})
export class HarnessToolCallEntity {
  @PrimaryGeneratedColumn("uuid")
  id: string;

  @Column({ type: "uuid" })
  stepAttemptId: string;

  @Column({ type: "varchar", length: 128 })
  callId: string;

  @Column({ type: "varchar", length: 64 })
  tool: string;

  @Column({ type: "integer" })
  schemaVersion: number;

  @Column({ type: "varchar", length: 64 })
  actionHash: string;

  @Column({ type: "varchar", length: 32 })
  role: string;

  @Column({ type: "uuid" })
  workspaceExecutionId: string;

  @Column({ type: "varchar", length: 64 })
  policyHash: string;

  @Column({ type: "varchar", length: 24 })
  decision: "ALLOW" | "DENY" | "REQUIRE_APPROVAL";

  @Column({ type: "varchar", length: 24 })
  status: "WAITING" | "CLAIMED" | "COMPLETED" | "DENIED" | "FAILED" | "UNCERTAIN";

  @Column({ type: "jsonb", nullable: true })
  result: Record<string, unknown> | null;

  @CreateDateColumn({ type: "timestamptz" })
  createdAt: Date;

  @UpdateDateColumn({ type: "timestamptz" })
  updatedAt: Date;
}
