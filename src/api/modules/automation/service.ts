import { eq } from "drizzle-orm";
import { Context, Effect, Layer, Result } from "effect";
import { problem } from "elysia";

import { automationDecisions, automationPreferences, automationRules } from "../../../db/schema";
import type { DatabaseConnection, DatabaseTransaction } from "../../lib/db";
import { Database } from "../../lib/db";
import { refreshRecords } from "../../lib/persisted-cache";
import type { FeedRelease } from "../discovery/model";
import { publicRelease } from "../plugins/helpers/releases";
import type { SourcePluginId } from "../plugins/model";
import {
  decodeAutomationDecision,
  decodeAutomationPreferences,
  decodeAutomationRule,
} from "./helpers/persistence";
import {
  compareQuality,
  compareReleases,
  defaultAutomationPreferences,
  localMatch,
  preferred,
} from "./helpers/rules";
import type {
  AutomationDecision,
  AutomationDraft,
  AutomationPreferences,
  AutomationRule,
} from "./model";

export class Automation extends Context.Service<Automation, Effect.Success<typeof make>>()(
  "tofu/automation",
) {}

export interface RuleOwnership {
  executorId?: string;
  key: string;
  ownerId: string;
}

export interface AutomationCandidateInput {
  contentKey: string;
  release: FeedRelease;
}

export interface IngestionInput {
  activeSources: SourcePluginId[];
  candidates: AutomationCandidateInput[];
  errors: string[];
  revision: number;
  ruleId: string;
  torrentIds: string[];
}

// The core persists decisions; integrations own discovery, scheduling and execution.
const make = Effect.gen(function* () {
  const db = yield* Database;

  const serviceRules = new Map<string, AutomationRule>();
  const serviceDecisions = new Map<string, AutomationDecision>();
  let servicePreferences = defaultAutomationPreferences;
  function serviceSnapshot() {
    let historyCount = 0;
    return structuredClone({
      automations: [...serviceRules.values()],
      decisions: [...serviceDecisions.values()]
        .sort((a, b) => b.createdAt - a.createdAt)
        .filter((decision) => {
          if (decision.status !== "added" && decision.status !== "ignored") {
            return true;
          }
          historyCount += 1;
          return historyCount <= 300;
        })
        .map((decision) => ({
          ...decision,
          release: publicRelease(decision.release),
          supersedes: decision.supersedes
            ? { ...decision.supersedes, release: publicRelease(decision.supersedes.release) }
            : null,
        })),
      preferences: servicePreferences,
      updatedAt: Date.now(),
    });
  }
  function serviceDecisionRecords() {
    return structuredClone([...serviceDecisions.values()]);
  }
  function serviceRuleSnapshot(id: string) {
    const rule = serviceRules.get(id);
    return rule ? structuredClone(rule) : undefined;
  }
  function serviceWritePreferences(
    currentDb: DatabaseConnection,
    preferences: AutomationPreferences,
  ) {
    const value = JSON.stringify(preferences);
    currentDb
      .insert(automationPreferences)
      .values({ id: "automation", value })
      .onConflictDoUpdate({ set: { value }, target: automationPreferences.id })
      .run();
    return preferences;
  }
  function serviceRefreshState() {
    const preferences = db
      .select()
      .from(automationPreferences)
      .where(eq(automationPreferences.id, "automation"))
      .get();
    servicePreferences = preferences
      ? {
          ...defaultAutomationPreferences,
          ...decodeAutomationPreferences(preferences.value),
        }
      : defaultAutomationPreferences;
    refreshRecords(serviceRules, db.select().from(automationRules).all(), decodeAutomationRule);
    refreshRecords(
      serviceDecisions,
      db.select().from(automationDecisions).all(),
      decodeAutomationDecision,
    );
  }
  const serviceEvaluate = Effect.fn("Automation.evaluate")(function* (
    draft: AutomationDraft,
    release: FeedRelease,
  ) {
    const reason = yield* Effect.sync(() => localMatch(draft, release));
    return { probability: null, reason, uncertain: false };
  });
  type Evaluation = Effect.Success<ReturnType<typeof serviceEvaluate>>;
  function servicePersistRule(rule: AutomationRule, connection?: DatabaseConnection) {
    const currentDb = connection ?? db;
    const value = JSON.stringify(rule);
    currentDb
      .insert(automationRules)
      .values({ id: rule.id, value })
      .onConflictDoUpdate({ set: { value }, target: automationRules.id })
      .run();
    if (!connection) {
      serviceRules.set(rule.id, rule);
    }
  }
  function serviceEnableRule(id: string, enabled: boolean, connection?: DatabaseConnection) {
    const rule = serviceRules.get(id);
    if (rule) {
      servicePersistRule(
        { ...rule, enabled, nextRunAt: Date.now(), revision: rule.revision + 1 },
        connection,
      );
    }
  }
  function serviceReassignDestination(id: string, tx: DatabaseConnection) {
    for (const rule of serviceRules.values()) {
      if (rule.destinationId === id) {
        servicePersistRule({ ...rule, destinationId: "default", revision: rule.revision + 1 }, tx);
      }
    }
  }
  function servicePersistDecision(decision: AutomationDecision, connection?: DatabaseConnection) {
    const value = JSON.stringify(decision);
    const currentDb = connection ?? db;
    currentDb
      .insert(automationDecisions)
      .values({ id: decision.id, value })
      .onConflictDoUpdate({ set: { value }, target: automationDecisions.id })
      .run();
    if (!connection) {
      serviceDecisions.set(decision.id, decision);
    }
  }
  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Preserve the existing ordered validation and lifecycle decisions in this operation.
  const servicePrepareRule = Effect.fn("Automation.prepareRule")(function* (
    id: string | null,
    draft: AutomationDraft,
    baselineCandidates: AutomationCandidateInput[] = [],
    ownership?: RuleOwnership,
  ) {
    const invalid = serviceValidateDraft(draft);
    if (invalid) {
      return invalid;
    }
    let previous = id ? (serviceRules.get(id) ?? null) : null;
    if (id && !previous) {
      return problem(404, { detail: "Unknown automation" });
    }
    if (!previous && ownership) {
      previous =
        [...serviceRules.values()].find(
          (item) => item.ownerId === ownership.ownerId && item.key === ownership.key,
        ) ?? null;
    }
    if (
      previous?.ownerId &&
      previous.ownerId !== "tofu.manual" &&
      ownership &&
      (previous.ownerId !== ownership.ownerId || (previous.key && previous.key !== ownership.key))
    ) {
      return problem(409, { detail: "This rule belongs to another integration" });
    }
    const rule: AutomationRule = {
      ...draft,
      createdAt: previous?.createdAt ?? Date.now(),
      deleteReplacedFiles: draft.deleteReplacedFiles === true,
      error: null,
      executorId:
        ownership?.executorId ?? previous?.executorId ?? ownership?.ownerId ?? "tofu.releases",
      id: previous?.id ?? crypto.randomUUID(),
      key: ownership?.key ?? previous?.key,
      lastRunAt: previous?.lastRunAt ?? null,
      nextRunAt: Date.now(),
      ownerId: ownership?.ownerId ?? previous?.ownerId ?? "tofu.manual",
      revision: (previous?.revision ?? 0) + 1,
      status: "active",
    };
    const baseline =
      previous || draft.includeExisting
        ? []
        : yield* servicePrepareBaseline(rule, baselineCandidates);
    return { baseline, expectedRevision: previous?.revision ?? null, rule };
  });
  function serviceValidateDraft(draft: AutomationDraft) {
    if (draft.matchMode === "pattern") {
      if (draft.title.length > 256) {
        return problem(400, { detail: "Pattern too long" });
      }
      const pattern = Result.try(() => new RegExp(draft.title, "iu"));
      if (Result.isFailure(pattern)) {
        return problem(400, { detail: "Invalid pattern" });
      }
    }
    if (!(draft.title.trim() && draft.sources.length)) {
      return problem(400, { detail: "Enter a title and at least one source" });
    }
    return null;
  }
  const servicePrepareBaseline = Effect.fn("Automation.prepareBaseline")(function* (
    rule: AutomationRule,
    candidates: AutomationCandidateInput[],
  ) {
    const baseline: AutomationDecision[] = [];
    for (const { release, contentKey } of candidates) {
      // evaluate each baseline before opening the write transaction.
      const evaluation = yield* serviceEvaluate(rule, release);
      if (!(evaluation.reason || evaluation.uncertain)) {
        baseline.push({
          automationId: rule.id,
          contentKey,
          createdAt: Date.now(),
          deadline: null,
          id: `${rule.id}:${contentKey}`,
          probability: null,
          reason: "Present before the rule was enabled",
          release,
          status: "ignored",
          torrentId: null,
        });
      }
    }
    return baseline;
  });
  function serviceWriteRule(tx: DatabaseTransaction, prepared: PreparedRule) {
    const stored = tx
      .select()
      .from(automationRules)
      .where(eq(automationRules.id, prepared.rule.id))
      .get();
    const revision = stored ? decodeAutomationRule(stored.value).revision : null;
    if (revision !== prepared.expectedRevision) {
      return problem(409, { detail: "Automation changed; reload the rule" });
    }
    if (prepared.rule.ownerId && prepared.rule.key) {
      const conflict = tx
        .select()
        .from(automationRules)
        .all()
        .some((row) => {
          const rule = decodeAutomationRule(row.value);
          return (
            rule.id !== prepared.rule.id &&
            rule.ownerId === prepared.rule.ownerId &&
            rule.key === prepared.rule.key
          );
        });
      if (conflict) {
        return problem(409, { detail: "This integration already owns a rule with that key" });
      }
    }
    for (const decision of prepared.baseline) {
      servicePersistDecision(decision, tx);
    }
    servicePersistRule(prepared.rule, tx);
    return prepared.rule;
  }
  function serviceDeleteRule(tx: DatabaseConnection, id: string) {
    if (!serviceRules.has(id)) {
      return problem(404, { detail: "Unknown automation" });
    }
    for (const row of tx.select().from(automationDecisions).all()) {
      const decision = decodeAutomationDecision(row.value);
      if (
        decision.automationId === id &&
        decision.status !== "added" &&
        decision.status !== "ignored"
      ) {
        servicePersistDecision(
          { ...decision, reason: "Automation deleted", status: "ignored" },
          tx,
        );
      }
    }
    tx.delete(automationRules).where(eq(automationRules.id, id)).run();
    return { ok: true };
  }
  const servicePrepareIngestion = Effect.fn("Automation.prepareIngestion")(function* (
    input: IngestionInput,
  ) {
    const rule = serviceRules.get(input.ruleId);
    if (!rule) {
      return problem(404, { detail: "Unknown automation" });
    }
    if (!rule.enabled || rule.revision !== input.revision) {
      return problem(409, { detail: "Automation changed; discard collected releases" });
    }
    const { groups, evaluations } = yield* serviceCandidateGroups(rule, input);
    const decisions: AutomationDecision[] = [];
    for (const [key, releases] of groups) {
      const decision = serviceChoose(rule, key, releases, evaluations, input.activeSources);
      if (decision) {
        decisions.push(decision);
      }
    }
    return { decisions, errors: input.errors, revision: input.revision, ruleId: rule.id };
  });
  function serviceWriteIngestion(tx: DatabaseTransaction, prepared: PreparedIngestion) {
    const ruleRow = tx
      .select()
      .from(automationRules)
      .where(eq(automationRules.id, prepared.ruleId))
      .get();
    const rule = ruleRow ? decodeAutomationRule(ruleRow.value) : null;
    if (!rule?.enabled || rule.revision !== prepared.revision) {
      return problem(409, { detail: "Automation changed; discard prepared decisions" });
    }
    for (const decision of prepared.decisions) {
      const row = tx
        .select()
        .from(automationDecisions)
        .where(eq(automationDecisions.id, decision.id))
        .get();
      const existing = row ? decodeAutomationDecision(row.value) : null;
      if (existing?.status === "ignored") {
        continue;
      }
      if (
        existing?.status === "added" &&
        (!decision.supersedes || existing.torrentId !== decision.supersedes.torrentId)
      ) {
        continue;
      }
      servicePersistDecision(decision, tx);
    }
    rule.lastRunAt = Date.now();
    rule.nextRunAt = rule.lastRunAt + rule.intervalMinutes * 60_000;
    rule.error = prepared.errors.length ? prepared.errors.join(" · ") : null;
    servicePersistRule(rule, tx);
    return { ruleId: rule.id };
  }
  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Preserve the existing ordered validation and lifecycle decisions in this operation.
  const serviceCandidateGroups = Effect.fn("Automation.candidateGroups")(function* (
    rule: AutomationRule,
    input: IngestionInput,
  ) {
    const candidates = new Map(
      input.candidates
        .filter(
          ({ release }) =>
            input.activeSources.includes(release.sourceId) &&
            rule.sources.includes(release.sourceId),
        )
        .map((candidate) => [`${candidate.release.sourceId}:${candidate.release.id}`, candidate]),
    );
    for (const decision of serviceDecisions.values()) {
      if (
        decision.automationId === rule.id &&
        ["waiting", "adding", "error"].includes(decision.status) &&
        input.activeSources.includes(decision.release.sourceId) &&
        rule.sources.includes(decision.release.sourceId)
      ) {
        candidates.set(`${decision.release.sourceId}:${decision.release.id}`, {
          contentKey: decision.contentKey,
          release: decision.release,
        });
      }
    }
    const groups = new Map<string, FeedRelease[]>();
    const evaluations = new Map<string, Evaluation>();
    const handledHashes = new Set(
      [...serviceDecisions.values()]
        .filter((decision) => decision.status === "added")
        .map((decision) => decision.torrentId),
    );
    const torrentIds = new Set(input.torrentIds);
    for (const [key, { release, contentKey }] of candidates) {
      const previous = serviceDecisions.get(`${rule.id}:${contentKey}`);
      const current = previous?.status === "added" ? previous : previous?.supersedes;
      if (
        (previous?.status === "added" && previous.supersedes) ||
        previous?.status === "ignored" ||
        (current &&
          (!(current.torrentId && torrentIds.has(current.torrentId)) ||
            preferred(rule, current.release) ||
            compareQuality(rule, release, current.release) >= 0)) ||
        (release.infoHash !== null && handledHashes.has(release.infoHash))
      ) {
        continue;
      }
      const evaluation = yield* serviceEvaluate(rule, release);
      if (evaluation.reason) {
        continue;
      }
      evaluations.set(key, evaluation);
      const group = groups.get(contentKey) ?? [];
      group.push(release);
      groups.set(contentKey, group);
    }
    return { evaluations, groups };
  });

  function serviceChoose(
    rule: AutomationRule,
    key: string,
    releases: FeedRelease[],
    evaluations: Map<string, Evaluation>,
    activeSources: SourcePluginId[],
  ) {
    const id = `${rule.id}:${key}`;
    const previous = serviceDecisions.get(id);
    const [release] = releases.sort((a, b) => compareReleases(rule, a, b));
    if (
      !release ||
      (previous && previous.status === "ignored") ||
      serviceRules.get(rule.id)?.revision !== rule.revision
    ) {
      return null;
    }
    const evaluation = evaluations.get(`${release.sourceId}:${release.id}`);
    const deadline = previous?.deadline ?? Date.now() + rule.waitMinutes * 60_000;
    const approved =
      previous?.approved === true &&
      previous.release.id === release.id &&
      previous.release.sourceId === release.sourceId;
    const bestAvailable = preferred({ ...rule, sources: activeSources }, release);
    let status: AutomationDecision["status"] = "adding";
    if (!approved && (!rule.automatic || evaluation?.uncertain)) {
      status = "review";
    } else if (!(approved || bestAvailable) && Date.now() < deadline) {
      status = "waiting";
    }
    return {
      approved,
      automationId: rule.id,
      contentKey: key,
      createdAt: previous?.createdAt ?? Date.now(),
      deadline,
      id,
      probability: evaluation?.probability ?? null,
      reason: "Title and formats accepted · ranked by priority",
      release,
      status,
      supersedes:
        previous?.status === "added" && previous.torrentId
          ? { release: previous.release, torrentId: previous.torrentId }
          : (previous?.supersedes ?? null),
      torrentId: null,
    } satisfies AutomationDecision;
  }
  function serviceApprove(id: string) {
    const decision = serviceDecisions.get(id);
    if (!decision) {
      return problem(404, { detail: "Unknown release" });
    }
    if (decision.status !== "added" && decision.status !== "ignored") {
      servicePersistDecision({
        ...decision,
        approved: true,
        reason: "Approved manually",
        status: "adding",
      });
    }
    return serviceSnapshot();
  }
  function serviceWriteDecisionResult(input: {
    decision: AutomationDecision;
    revision: number;
    status: AutomationDecision["status"];
    torrentId: string | null;
    reason: string;
    supersedes?: AutomationDecision["supersedes"];
  }) {
    const rule = serviceRules.get(input.decision.automationId);
    const current = serviceDecisions.get(input.decision.id);
    if (
      !rule?.enabled ||
      rule.revision !== input.revision ||
      !current ||
      current.status === "ignored" ||
      current.release.id !== input.decision.release.id ||
      current.release.sourceId !== input.decision.release.sourceId
    ) {
      return false;
    }
    servicePersistDecision({
      ...current,
      reason: input.reason,
      status: input.status,
      supersedes: input.supersedes === undefined ? current.supersedes : input.supersedes,
      torrentId: input.torrentId,
    });
    return true;
  }
  function serviceRecordFailure(id: string, revision: number) {
    const rule = serviceRules.get(id);
    if (rule?.revision === revision) {
      servicePersistRule({
        ...rule,
        error: "Check interrupted; retry scheduled",
        nextRunAt: Date.now() + 60_000,
      });
    }
  }
  function serviceIgnoreDecision(tx: DatabaseConnection, id: string) {
    const decision = serviceDecisions.get(id);
    if (!decision) {
      return problem(404, { detail: "Unknown release" });
    }
    servicePersistDecision({ ...decision, reason: "Ignored manually", status: "ignored" }, tx);
    return { ok: true };
  }
  serviceRefreshState();

  return {
    approve: serviceApprove,
    db,
    decisionRecords: serviceDecisionRecords,
    deleteRule: serviceDeleteRule,
    enableRule: serviceEnableRule,
    evaluate: serviceEvaluate,
    ignoreDecision: serviceIgnoreDecision,
    prepareIngestion: servicePrepareIngestion,
    prepareRule: servicePrepareRule,
    reassignDestination: serviceReassignDestination,
    recordFailure: serviceRecordFailure,
    refreshState: serviceRefreshState,
    ruleSnapshot: serviceRuleSnapshot,
    snapshot: serviceSnapshot,
    writeDecisionResult: serviceWriteDecisionResult,
    writeIngestion: serviceWriteIngestion,
    writePreferences: serviceWritePreferences,
    writeRule: serviceWriteRule,
  };
});

export const automationLayer = Layer.effect(Automation, make);

export interface PreparedRule {
  baseline: AutomationDecision[];
  expectedRevision: number | null;
  rule: AutomationRule;
}
interface PreparedIngestion {
  decisions: AutomationDecision[];
  errors: string[];
  revision: number;
  ruleId: string;
}
