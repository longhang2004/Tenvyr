import { Column, Entity, PrimaryColumn } from "typeorm";

@Entity("harness_project_memory")
export class HarnessProjectMemoryEntity {
  @PrimaryColumn({ type: "uuid" })
  workspaceId: string;

  @Column({ type: "varchar", length: 64 })
  scopeHash: string;

  @Column({ type: "jsonb", nullable: true })
  summary: Record<string, string> | null;
}
