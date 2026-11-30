import { openRow, openRows, sealJson } from "./storage/content-crypto";
import { BadRequestException, Injectable, Logger, Optional } from "@nestjs/common";
import { PostgresService } from "./storage/postgres.service";
import { MISSIVE_LIST_COLUMNS } from "./storage/storage.service";
import type {
  Missive,
  Rule,
  RuleCondition,
  RuleAction,
} from "@theaiinc/missive-core";
import { validateRuleActions } from "./rule-webhook";
import { WebhookService, type RawSource } from "./webhook.service";

@Injectable()
export class RuleService {
  private readonly logger = new Logger(RuleService.name);

  constructor(
    private readonly pg: PostgresService,
    @Optional() private readonly webhooks?: WebhookService,
  ) {}

  /** Refuses actions that can't run as written (a webhook to a URL that isn't allowlisted). */
  private checkActions(actions: RuleAction[] | undefined) {
    const problem = validateRuleActions(actions);
    if (problem) throw new BadRequestException(problem);
  }

  // ── CRUD ──

  async list(): Promise<Rule[]> {
    const { rows } = await this.pg.query(
      "SELECT * FROM rules ORDER BY priority DESC, created_at ASC"
    );
    return (await openRows("rules", rows)).map(rowToRule);
  }

  /** Clear rules_evaluated_at on all missives so they are re-evaluated against changed rules. */
  private async resetEvaluations(): Promise<void> {
    await this.pg.query("UPDATE missives SET rules_evaluated_at = NULL WHERE rules_evaluated_at IS NOT NULL");
  }

  async get(id: string): Promise<Rule | null> {
    const { rows } = await this.pg.query(
      "SELECT * FROM rules WHERE id = $1",
      [id]
    );
    return rows.length > 0 ? rowToRule(await openRow("rules", rows[0])) : null;
  }

  async create(data: {
    name: string;
    description?: string;
    conditions: RuleCondition[];
    actions: RuleAction[];
    enabled?: boolean;
    priority?: number;
  }): Promise<Rule> {
    this.checkActions(data.actions);
    const id = `rule_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const { rows } = await this.pg.query(
      `INSERT INTO rules (id, name, description, conditions, actions, enabled, priority, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,NOW(),NOW())
       RETURNING *`,
      [
        id,
        data.name,
        data.description ?? null,
        await sealJson("rules", "conditions", data.conditions),
        JSON.stringify(data.actions),
        data.enabled ?? true,
        data.priority ?? 0,
      ]
    );
    await this.resetEvaluations();
    return rowToRule(await openRow("rules", rows[0]));
  }

  async update(
    id: string,
    data: Partial<{
      name: string;
      description: string;
      conditions: RuleCondition[];
      actions: RuleAction[];
      enabled: boolean;
      priority: number;
    }>
  ): Promise<Rule | null> {
    if (data.actions !== undefined) this.checkActions(data.actions);
    // Switching a rule back on checks its webhook target is (still) allowed.
    else if (data.enabled === true) {
      const current = await this.get(id);
      if (current) this.checkActions(current.actions);
    }
    const sets: string[] = [];
    const params: any[] = [];
    let idx = 1;

    if (data.name !== undefined) {
      sets.push(`name = $${idx}`); params.push(data.name); idx++;
    }
    if (data.description !== undefined) {
      sets.push(`description = $${idx}`); params.push(data.description); idx++;
    }
    if (data.conditions !== undefined) {
      sets.push(`conditions = $${idx}`); params.push(await sealJson("rules", "conditions", data.conditions)); idx++;
    }
    if (data.actions !== undefined) {
      sets.push(`actions = $${idx}`); params.push(JSON.stringify(data.actions)); idx++;
    }
    if (data.enabled !== undefined) {
      sets.push(`enabled = $${idx}`); params.push(data.enabled); idx++;
    }
    if (data.priority !== undefined) {
      sets.push(`priority = $${idx}`); params.push(data.priority); idx++;
    }

    if (sets.length === 0) return this.get(id);

    sets.push(`updated_at = NOW()`);
    params.push(id);
    const { rows } = await this.pg.query(
      `UPDATE rules SET ${sets.join(", ")} WHERE id = $${idx} RETURNING *`,
      params
    );
    await this.resetEvaluations();
    return rows.length > 0 ? rowToRule(await openRow("rules", rows[0])) : null;
  }

  async remove(id: string): Promise<void> {
    await this.pg.query("DELETE FROM rules WHERE id = $1", [id]);
    await this.resetEvaluations();
  }

  // ── Learned from your filing ──

  /**
   * Remembers where you file a sender's mail, as a rule you can review (and
   * edit, switch off or delete) on the Rules page: "Mail from x@y.com →
   * Spam". Marking spam / not spam is decisive at once; a plain move needs a
   * second conversation from that sender filed to the same folder. A later
   * choice for the sender changes the rule; a rule of your own for that
   * sender is left alone.
   */
  async learnFiling(address: string | undefined, folder: string, decisive: boolean): Promise<Rule | null> {
    const sender = address?.trim().toLowerCase();
    if (!sender?.includes("@") || !folder) return null;
    const forSender = (await this.list()).filter((r) =>
      r.conditions.some((c) => c.field === "from_address" && c.operator === "equals" && c.value.toLowerCase() === sender),
    );
    if (forSender.some((r) => !isLearned(r))) return null;
    const learned = forSender[0];
    if (learned && moveTarget(learned) === folder) return null;
    if (!learned && !decisive && (await this.filedThreads(sender, folder)) < 2) return null;
    const rule = {
      name: `Mail from ${sender} → ${folderLabel(folder)}`,
      description: LEARNED,
      conditions: [{ field: "from_address" as const, operator: "equals" as const, value: sender }],
      actions: [{ type: "move_to_folder" as const, params: { folder } }],
      // Below rules you write yourself (higher runs first; the first match wins).
      priority: -1,
    };
    return learned ? this.update(learned.id, rule) : this.create(rule);
  }

  /** How many of the sender's conversations you have filed into `folder` yourself. */
  private async filedThreads(sender: string, folder: string): Promise<number> {
    const { rows } = await this.pg.query(
      `SELECT thread_id, sender_address FROM missives
        WHERE filed_by_user_at IS NOT NULL AND folder = $1 AND direction = 'inbound'
        ORDER BY filed_by_user_at DESC LIMIT 500`,
      [folder],
    );
    const open = await openRows("missives", rows);
    return new Set(open.filter((r: any) => String(r.sender_address ?? "").trim().toLowerCase() === sender).map((r: any) => r.thread_id)).size;
  }

  /**
   * Where your rules would put a message (the first enabled rule that matches,
   * if it moves or archives), without applying anything. The organizer leaves
   * such mail where the rule puts it.
   */
  async ruledFolder(): Promise<(row: any) => string | null> {
    const enabled = (await this.list()).filter((r) => r.enabled);
    return (row) => {
      const m = rowToSimpleMissive(row);
      const rule = enabled.find((r) => this.matches(r, m));
      return rule ? moveTarget(rule) : null;
    };
  }

  // ── Evaluation ──

  /**
   * Evaluate all enabled rules against a missive.
   * Returns the actions from the highest-priority matching rule.
   * Marks the missive as evaluated so it won't be picked up again.
   */
  async evaluate(missive: Missive): Promise<RuleAction[]> {
    return (await this.match(missive))?.actions ?? [];
  }

  /**
   * Evaluates the rules against a message and applies the first match's
   * actions; what the ingest paths (and the periodic re-evaluation) call.
   * `raw` is the message's RFC822 source when the path has it (webhook
   * actions send it; without it they are skipped). Returns the actions run.
   */
  async run(missive: Missive, raw?: RawSource): Promise<RuleAction[]> {
    const rule = await this.match(missive);
    if (!rule) return [];
    await this.applyActions(missive.id, rule.actions, { rule, missive, raw });
    return rule.actions;
  }

  /** The highest-priority enabled rule matching `missive` (counted as applied); marks it evaluated. */
  private async match(missive: Missive): Promise<Rule | null> {
    const rules = await this.list();
    const enabled = rules.filter((r) => r.enabled);

    for (const rule of enabled) {
      if (this.matches(rule, missive)) {
        // Track that this rule was applied
        await this.pg.query(
          `UPDATE rules SET applied_count = applied_count + 1, last_applied_at = NOW() WHERE id = $1`,
          [rule.id]
        );
        // Mark missive as evaluated
        await this.pg.query(
          "UPDATE missives SET rules_evaluated_at = NOW() WHERE id = $1",
          [missive.id]
        );
        return rule;
      }
    }

    // No rule matched — still mark as evaluated to avoid re-scanning
    await this.pg.query(
      "UPDATE missives SET rules_evaluated_at = NOW() WHERE id = $1",
      [missive.id]
    );

    return null;
  }

  /**
   * Evaluate all enabled rules against every missive in the database.
   * Applies matching actions immediately.
   */
  async evaluateAll(): Promise<{ applied: number; total: number }> {
    const { rows } = await this.pg.query(
      `SELECT ${MISSIVE_LIST_COLUMNS} FROM missives ORDER BY received_at DESC`
    );
    const missives = (await openRows("missives", rows)).map(rowToSimpleMissive);
    let applied = 0;

    for (const missive of missives) {
      const actions = await this.run(missive);
      if (actions.length > 0) applied++;
    }

    return { applied, total: missives.length };
  }

  /**
   * Evaluate all enabled rules against missives that haven't been evaluated
   * yet, or missives that were updated since their last evaluation
   * (e.g. after classification was set). Used by SyncScheduler for periodic
   * auto-evaluation so rules based on classification fields are applied
   * retroactively after the OrganizerService processes them.
   */
  async evaluatePending(limit = 50): Promise<{ applied: number; evaluated: number }> {
    const { rows } = await this.pg.query(
      `SELECT ${MISSIVE_LIST_COLUMNS} FROM missives
       WHERE rules_evaluated_at IS NULL
          OR rules_evaluated_at < updated_at
       ORDER BY rules_evaluated_at NULLS FIRST, received_at DESC
       LIMIT $1`,
      [limit]
    );
    if (rows.length === 0) return { applied: 0, evaluated: 0 };

    const missives = (await openRows("missives", rows)).map(rowToSimpleMissive);
    let applied = 0;

    for (const missive of missives) {
      const actions = await this.run(missive);
      if (actions.length > 0) applied++;
    }

    return { applied, evaluated: missives.length };
  }

  /**
   * Execute action list against a missive.
   */
  async applyActions(
    missiveId: string,
    actions: RuleAction[],
    context?: { rule: Rule; missive: Missive; raw?: RawSource },
  ): Promise<void> {
    for (const action of actions) {
      switch (action.type) {
        case "move_to_folder": {
          const folder = action.params?.folder;
          if (folder) {
            await this.pg.query(
              "UPDATE missives SET folder = $1, updated_at = NOW() WHERE id = $2",
              [folder, missiveId]
            );
          }
          break;
        }
        case "archive": {
          await this.pg.query(
            "UPDATE missives SET folder = 'archived', status = 'archived', updated_at = NOW() WHERE id = $1",
            [missiveId]
          );
          break;
        }
        case "mark_read": {
          await this.pg.query(
            "UPDATE missives SET status = 'read', updated_at = NOW() WHERE id = $1",
            [missiveId]
          );
          break;
        }
        case "mark_unread": {
          await this.pg.query(
            "UPDATE missives SET status = 'unread', updated_at = NOW() WHERE id = $1",
            [missiveId]
          );
          break;
        }
        case "label": {
          const label = action.params?.label;
          if (label) {
            await this.pg.query(
              "UPDATE missives SET classification = $1, updated_at = NOW() WHERE id = $2",
              [label, missiveId]
            );
          }
          break;
        }
        case "delete": {
          await this.pg.query(
            "UPDATE missives SET status = 'deleted', updated_at = NOW() WHERE id = $1",
            [missiveId]
          );
          break;
        }
        case "webhook": {
          // Queued and sent in the background (WebhookService); never holds up ingest.
          const url = action.params?.url;
          if (!context || !this.webhooks || !url) {
            this.logger.warn(`Webhook action skipped for missive ${missiveId}: ${!url ? "no URL" : "no rule context"}`);
            break;
          }
          await this.webhooks.enqueue(context.rule, url, context.missive, context.raw);
          break;
        }
        // "notify" is handled server-side via event emitter (future)
        default:
          break;
      }
    }
  }

  /** Check if a rule's conditions all match a missive (AND logic) */
  private matches(rule: Rule, m: Missive): boolean {
    return rule.conditions.every((c) => this.evaluateCondition(c, m));
  }

  private evaluateCondition(c: RuleCondition, m: Missive): boolean {
    const actual = this.getFieldValue(c.field, m);
    if (actual === undefined) return false;

    switch (c.operator) {
      case "equals":
        return String(actual).toLowerCase() === c.value.toLowerCase();
      case "not_equals":
        return String(actual).toLowerCase() !== c.value.toLowerCase();
      case "contains":
        return String(actual).toLowerCase().includes(c.value.toLowerCase());
      case "not_contains":
        return !String(actual).toLowerCase().includes(c.value.toLowerCase());
      case "matches":
        try {
          return new RegExp(c.value, "i").test(String(actual));
        } catch {
          return false;
        }
      case "before":
        return new Date(m.receivedAt) < new Date(c.value);
      case "after":
        return new Date(m.receivedAt) > new Date(c.value);
      default:
        return false;
    }
  }

  private getFieldValue(
    field: string,
    m: Missive
  ): string | boolean | undefined {
    switch (field) {
      case "from_address":
        return m.from.address;
      case "from_domain":
        return m.from.address?.split("@")[1];
      case "subject_contains":
      case "subject_matches":
        return m.subject ?? "";
      case "body_contains":
        return m.body;
      case "has_attachments":
        return (m.attachments?.length ?? 0) > 0;
      case "channel":
        return m.channel;
      case "classification":
        return m.classification ?? "";
      case "account_email":
        return m.accountEmail ?? "";
      case "direction":
        return m.direction;
      case "received_before":
      case "received_after":
        return m.receivedAt;
      default:
        return undefined;
    }
  }
}

/** The description that marks a rule Missive wrote from your own filing (RuleService.learnFiling). */
export const LEARNED = "Learned from where you filed this sender's mail. Edit or delete it if that's not what you want.";
const isLearned = (r: Rule) => r.description === LEARNED;

/** The folder a rule moves mail to ("archived" for archive), if it moves it. */
function moveTarget(rule: Rule): string | null {
  for (const a of rule.actions) {
    if (a.type === "archive") return "archived";
    if (a.type === "move_to_folder" && a.params?.folder) return String(a.params.folder);
  }
  return null;
}

const folderLabel = (slug: string) => slug.charAt(0).toUpperCase() + slug.slice(1);

function rowToRule(row: any): Rule {
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? undefined,
    enabled: row.enabled,
    conditions:
      typeof row.conditions === "string"
        ? JSON.parse(row.conditions)
        : row.conditions,
    actions:
      typeof row.actions === "string"
        ? JSON.parse(row.actions)
        : row.actions,
    priority: row.priority,
    appliedCount: row.applied_count,
    lastAppliedAt: row.last_applied_at
      ? row.last_applied_at.toISOString()
      : undefined,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

/** Convert a DB row to a minimal Missive object for rule evaluation */
function rowToSimpleMissive(row: any): Missive {
  return {
    id: row.id,
    threadId: row.thread_id,
    channel: row.channel,
    direction: row.direction,
    provider: row.provider,
    providerMessageId: row.provider_message_id,
    subject: row.subject ?? undefined,
    body: row.body,
    bodyHtml: row.body_html ?? undefined,
    from: { name: row.sender_name ?? undefined, address: row.sender_address },
    to: typeof row.recipients === "string" ? JSON.parse(row.recipients) : row.recipients,
    status: row.status,
    classification: row.classification ?? undefined,
    folder: row.folder ?? "inbox",
    accountEmail: row.account_email ?? undefined,
    receivedAt: row.received_at.toISOString(),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}
