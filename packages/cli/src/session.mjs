/**
 * The interactive conversation: observe one execution, answer coordinator
 * waits, cancel, detach, and follow up without losing the worktree.
 *
 * The control plane owns every transition. This class only reads
 * authoritative state and issues the same audited commands the Workbench
 * issues, each with its own idempotency key.
 */
import { randomUUID } from "node:crypto";
import { sanitizeText } from "./guards.mjs";
import { normalizeGoal } from "./team.mjs";
import {
  commandHelp,
  describeAttempts,
  describeDecisions,
  describeRun,
  describeWorkspace,
  formatDetach,
  formatDiff,
  formatPendingDecision,
  isTerminalPhase,
} from "./view.mjs";

const MAX_EVENT_KEYS = 200;

export class Conversation {
  #client;
  #io;
  #sleep;
  #pollMs;
  #generation = 0;
  #poller = null;
  #lastKey = null;
  #lastPhase = null;
  #lastTools = "";
  #cursor = null;
  #seenEvents = new Set();
  #eventCounts = new Map();
  #pendingEvents = 0;
  #decisions = new Map();

  /**
   * @param {object} options
   * @param {import("./client.mjs").GatewayClient} options.client
   * @param {{say:Function, ask:Function, onSignal?:Function, close?:Function}} options.io
   * @param {string} options.executionId
   * @param {object|null} options.config frozen coordination config for follow-ups
   * @param {Function|null} options.startNewRun `(goal) => Promise<{executionId,config}>`
   */
  constructor({ client, io, executionId, config = null, startNewRun = null, submitFollowUp = null, pollMs = 1500, sleep = null }) {
    this.#client = client;
    this.#io = io;
    this.#pollMs = pollMs;
    this.#sleep = sleep ?? ((ms) => new Promise(resolve => {
      const timer = setTimeout(resolve, ms);
      this.wake = () => { clearTimeout(timer); resolve(); };
    }));
    this.submitFollowUp = submitFollowUp;
    this.executionId = executionId;
    this.config = config;
    this.startNewRun = startNewRun;
    this.finished = false;
  }

  say(line) {
    this.#io.say(sanitizeText(String(line)));
  }

  /** Start background observation. Safe to call once per attached execution. */
  async start() {
    // Take the generation BEFORE yielding: a detach that races this call must
    // win, otherwise a poller outlives the terminal.
    const generation = ++this.#generation;
    this.wake?.();
    await this.#poller?.catch(() => {});
    if (generation !== this.#generation) return this;
    this.#lastKey = null;
    this.#lastPhase = null;
    this.#cursor = null;
    this.#poller = this.#poll(generation);
    return this;
  }

  async stop() {
    this.#generation += 1;
    this.wake?.();
    await this.#poller?.catch(() => {});
    this.#poller = null;
  }

  async #poll(generation) {
    let delay = this.#pollMs;
    for (;;) {
      if (generation !== this.#generation) return;
      try {
        const projection = await this.#client.getExecution(this.executionId);
        if (generation !== this.#generation) return;
        const described = describeRun(projection);
        if (described && described.key !== this.#lastKey) {
          this.#lastKey = described.key;
          this.say(described.line);
          for (const attempt of describeAttempts(projection).slice(0, 3)) this.say(attempt);
        }
        const toolKey = projection.pendingTools?.map(item => item.actionHash).join(",") ?? "";
        if (toolKey !== this.#lastTools) {
          this.#lastTools = toolKey;
          this.#showTools(projection);
        }
        const phase = projection?.coordination?.run?.phase ?? null;
        if (phase && phase !== this.#lastPhase) {
          this.#lastPhase = phase;
          if (phase === "WAITING_FOR_HUMAN") {
            for (const line of formatPendingDecision(projection) ?? []) this.say(line);
            this.say("decide with /approve or /deny — a timeout never decides for you");
          }
          if (isTerminalPhase(phase)) {
            this.finished = true;
            const workspaceLine = describeWorkspace(projection);
            if (workspaceLine) this.say(workspaceLine);
            this.say("run finished — /diff for evidence, /new for an unrelated goal, or type a follow-up");
          }
        }
        await this.#readEvents(generation);
        delay = this.#pollMs;
      } catch (error) {
        // A dropped connection is not a state change: back off, then re-read.
        delay = Math.min(delay * 2, 5000);
        if (delay === 5000) this.say(`poll backoff: ${String(error?.message ?? error).slice(0, 200)}`);
      }
      if (generation !== this.#generation) return;
      await this.#sleep(delay);
    }
  }

  async #readEvents(generation) {
    const page = await this.#client.listEvents(this.executionId, this.#cursor, 50);
    if (generation !== this.#generation) return;
    for (const event of page.events) {
      const marker = `${event?.receivedAt ?? ""}|${event?.id ?? ""}`;
      if (this.#seenEvents.has(marker)) continue;
      this.#seenEvents.add(marker);
      if (this.#seenEvents.size > MAX_EVENT_KEYS) {
        const [oldest] = this.#seenEvents;
        this.#seenEvents.delete(oldest);
      }
      const type = /^[a-zA-Z0-9._-]{1,48}$/.test(event?.type) && (this.#eventCounts.has(event.type) || this.#eventCounts.size < 32) ? event.type : "unknown";
      this.#eventCounts.set(type, (this.#eventCounts.get(type) ?? 0) + 1);
      this.#pendingEvents += 1;
    }
    const last = page.events.at(-1);
    if (page.next || (last?.receivedAt && last?.id)) this.#cursor = page.next ?? { receivedAt: last.receivedAt, id: last.id };
    if (this.#pendingEvents > 0) {
      const summary = [...this.#eventCounts]
        .slice(-4)
        .map(([type, count]) => `${type}:${count}`)
        .join(" ");
      this.say(`events      +${this.#pendingEvents} ${summary}`);
      this.#pendingEvents = 0;
    }
  }

  /** Read the full authoritative state and print the operator view. */
  async status() {
    const projection = await this.#client.getExecution(this.executionId);
    if (projection?.error) {
      this.say(`gateway: ${projection.error.message}`);
      return projection;
    }
    const execution = projection?.execution ?? {};
    this.say(`execution   ${this.executionId} · ${execution.status ?? "unknown"}`);
    const line = describeRun(projection);
    if (line) this.say(line.line);
    const workspaceLine = describeWorkspace(projection);
    if (workspaceLine) this.say(workspaceLine);
    if (!projection.pendingTools?.length) this.say("tools       unknown · no trusted tool summary on this surface");
    this.#showTools(projection);
    for (const decision of describeDecisions(projection)) this.say(decision);
    for (const attempt of describeAttempts(projection)) this.say(attempt);
    if (projection?.approvals?.pending > 0) {
      this.say(`approvals   ${projection.approvals.pending} tool/policy request(s) pending — separate from a coordinator wait`);
    }
    return projection;
  }

  async diff() {
    try {
      const diff = await this.#client.getExecutionDiff(this.executionId);
      for (const line of formatDiff(diff)) this.say(line);
      return diff;
    } catch (error) {
      this.say(`diff        unknown (${String(error?.message ?? error).slice(0, 200)})`);
      return null;
    }
  }

  #runId(projection) {
    return projection?.coordination?.run?.runId ?? null;
  }

  #showTools(projection) {
    for (const tool of projection.pendingTools ?? []) {
      this.say(`tool        ${tool.tool} · ${tool.actor} (${tool.role}) · lease ${tool.workspaceExecutionId}`);
      this.say(`expires     ${tool.expiresAt} · budget ${JSON.stringify(tool.budget ?? "unreported")}`);
      const preview = JSON.stringify(tool.preview);
      for (let i = 0; i < preview.length; i += 2000) this.say(`preview     ${preview.slice(i, i + 2000)}`);
      this.say(`/allow-tool ${tool.actionHash} or /deny-tool ${tool.actionHash}`);
    }
  }

  async decideTool(hash, approve) {
    const projection = await this.#client.getExecution(this.executionId);
    const tool = projection.pendingTools?.find(item => item.actionHash === hash);
    if (!tool || !/^[a-f0-9]{64}$/.test(hash)) {
      this.say("No matching pending tool. Review /status.");
      return;
    }
    const receipt = await this.#client.decideTool(tool.proposalId, hash, approve);
    this.say(`tool        ${receipt.result.status}`);
  }

  async approve(approve) {
    const projection = await this.status();
    const runId = this.#runId(projection);
    const phase = projection?.coordination?.run?.phase;
    if (!runId || phase !== "WAITING_FOR_HUMAN") {
      this.say(`no coordinator wait to ${approve ? "approve" : "deny"} (phase ${phase ?? "unknown"})`);
      return null;
    }
    // Re-read immediately before the command: only the exact pending run may resolve.
    for (const line of formatPendingDecision(projection)) this.say(line);
    const { currentIterationNumber, waitReason } = projection.coordination.run;
    const fresh = await this.#client.getExecution(this.executionId);
    if (this.#runId(fresh) !== runId || fresh?.coordination?.run?.phase !== "WAITING_FOR_HUMAN"
        || fresh.coordination.run.currentIterationNumber !== currentIterationNumber
        || fresh.coordination.run.waitReason !== waitReason) {
      this.say("coordinator wait changed while deciding — re-read with /status");
      return null;
    }
    const intent = JSON.stringify([runId, currentIterationNumber, waitReason, approve]);
    if (!this.#decisions.has(intent)) this.#decisions.set(intent, randomUUID());
    const receipt = await this.#client.resolveWait(runId, approve, this.#decisions.get(intent), {
      expectedIterationNumber: currentIterationNumber, expectedWaitReason: waitReason ?? null,
    });
    this.say(`wait        ${receipt.outcome} (${approve ? "approved" : "denied"})`);
    return receipt;
  }

  async cancel() {
    if (!this.#decisions.has("cancel")) this.#decisions.set("cancel", randomUUID());
    const receipt = await this.#client.cancelExecution(this.executionId, this.#decisions.get("cancel"));
    this.say("cancel      " + receipt.outcome + " · checking current state");
    const observed = await this.status();
    if (!isTerminalPhase(observed?.coordination?.run?.phase)) this.say("cancel pending · waiting for terminal state");
    return receipt;
  }

  async followUp(rawGoal) {
    const normalized = normalizeGoal(rawGoal);
    if (!normalized.ok) {
      this.say(normalized.error);
      return null;
    }
    const projection = await this.#client.getExecution(this.executionId);
    const phase = projection?.coordination?.run?.phase;
    if (!isTerminalPhase(phase)) {
      this.say(`this run is still ${phase}; a follow-up needs a finished run (/status, /cancel)`);
      return null;
    }
    const config = projection.coordination.run.config ?? this.config;
    if (!config) {
      this.say("cannot follow up: this execution has no coordinated run config to reuse");
      return null;
    }
    const request = { config, followUpGoal: normalized.goal };
    const receipt = this.submitFollowUp
      ? await this.submitFollowUp(this.executionId, request)
      : await this.#client.continueExecution(this.executionId, { ...request, idempotencyKey: randomUUID() });
    if (!receipt) return null;
    const child = receipt.result.executionId;
    this.say(`follow-up   ${receipt.outcome} → child ${child} (source ${this.executionId})`);
    return { executionId: child, receipt };
  }

  /** Attach to a child execution after a follow-up. */
  reattach(executionId) {
    this.executionId = executionId;
    this.finished = false;
    this.#lastKey = null;
    this.#lastPhase = null;
    this.#cursor = null;
    this.#seenEvents = new Set();
    this.#decisions.clear();
    this.#eventCounts = new Map();
    this.#pendingEvents = 0;
    return this;
  }

  async detach() {
    await this.stop();
    if (this.executionId) for (const line of formatDetach(this.executionId)) this.say(line);
  }

  /** Read-eval loop. Returns the process exit code. */
  async loop() {
    this.say("");
    this.say(commandHelp().join("\n"));
    for (;;) {
      const raw = await this.#io.ask("> ");
      if (raw === null || raw === undefined) {
        break;
      }
      const line = String(raw).trim();
      if (line.length === 0) continue;
      if (line.startsWith("/")) {
        const command = line;
        try {
          if (command === "/exit" || command === "/quit") {
            break;
          }
          if (!this.executionId && command !== "/help") { this.say("Enter a new goal first."); continue; }
          if (command === "/status") await this.status();
          else if (command === "/diff") await this.diff();
          else if (/^\/(allow|deny)-tool /.test(command)) {
            await this.decideTool(command.split(" ")[1], command.startsWith("/allow-tool "));
          }
          else if (command === "/approve") await this.approve(true);
          else if (command === "/deny") await this.approve(false);
          else if (command === "/cancel") await this.cancel();
          else if (command === "/new") {
            await this.detach();
            this.executionId = null;
            this.config = null;
            this.finished = false;
            this.say("context cleared — the next goal starts a new run with no follow-up link");
          } else if (command === "/help") this.say(commandHelp().join("\n"));
          else this.say(`unknown command ${command.slice(0, 40)} — /help`);
        } catch (error) {
          this.say(`error       ${String(error?.message ?? error).slice(0, 400)}`);
        }
        continue;
      }

      try {
        if (!this.executionId) {
          const created = await this.startNewRun?.(line);
          if (created) {
            this.reattach(created.executionId);
            this.config = created.config ?? null;
            await this.start();
          }
          continue;
        }
        const followed = await this.followUp(line);
        if (followed) {
          await this.stop();
          this.reattach(followed.executionId);
          await this.start();
        }
      } catch (error) {
        this.say(`error       ${String(error?.message ?? error).slice(0, 400)}`);
      }
    }
    await this.detach();
    return 0;
  }
}
