import { createDrizzleTaskStore } from "../../src/modules/tasks/drizzle-task-store.js";
import { readGoalAgents } from "../../src/modules/goals/agent-roles.js";
import { readProjectAgents } from "../../src/modules/projects/project-agents.js";
import { runExecutions } from "../../src/db/schema.js";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { acquireExecutionOwner } from "../../src/modules/execution/execution-owner.js";
import { createAutomaticRecovery } from "../../src/modules/execution/automatic-recovery.js";
import type { GoalDefinition, GoalPlan } from "@agent-hub/contracts";
import { openDatabase } from "../../src/db/connection.js";
import {
  goals,
  planningCycles,
  projects,
  runs,
  tasks,
  developmentRepositories,
  serviceTargets,
  serviceObservations,
} from "../../src/db/schema.js";
import { createDrizzleGoalStore } from "../../src/modules/goals/drizzle-goal-store.js";
import {
  createPlanningStore,
  readPlanningContext,
} from "../../src/modules/goals/planning-store.js";
import {
  createPreparedExecutor,
  cleanupPreparedRun,
  verifyPreparedResult,
} from "../../src/modules/execution/workflows/prepared-executor.js";
import { preparedInputRoot } from "../../src/modules/workspace/prepared-workspace.js";
import { createDrizzleRunStore } from "../../src/modules/execution/drizzle-run-store.js";
import { createDrizzleRecoveryStore } from "../../src/modules/execution/drizzle-recovery-store.js";
import { createRecoveryProcessor } from "../../src/modules/execution/recover-task.js";
import { runTask } from "../../src/modules/execution/run-task.js";
import { parseAnalysisWorkflow } from "../../src/modules/execution/analysis-workflow.js";
import { createProjectBudgetStore } from "../../src/modules/budgets/project-budget-store.js";
import { readPlanningWork } from "../../src/modules/goals/planning-work-state.js";
import { initialRetryState, defaultRetryPolicy } from "../../src/modules/execution/retry-policy.js";
import type { AnalysisExecutor, AnalysisRequest } from "../../src/modules/execution/analysis.js";
import { createDrizzleServiceStore } from "../../src/modules/services/drizzle-service-store.js";
import { createServiceObserver } from "../../src/modules/services/service-observer.js";
import { serviceInspections } from "../../src/db/schema.js";

const definition: GoalDefinition = {
  description: "Complete an example app",
  completionCriteria: "Tests prove the changes",
  kind: "finite",
  priority: 50,
  allowedPaths: ["src", "tests"],
  excludedPaths: ["src/private"],
  checkIntervalMs: 60000,
  budget: { windowMs: 3600000, maxCalls: 20, maxRunMs: 1800000 },
};
let directory: string, source: string, root: string, projectId: string, goalId: string;
let database: ReturnType<typeof openDatabase>,
  store: ReturnType<typeof createDrizzleRunStore>,
  planner: ReturnType<typeof createPlanningStore>,
  goalStore: ReturnType<typeof createDrizzleGoalStore>;
function git(...args: string[]) {
  return execFileSync(
    "git",
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    {
      cwd: source,
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  ).trim();
}
beforeEach(() => {
  directory = realpathSync(mkdtempSync(join(tmpdir(), "hub-goal-plan-")));
  source = join(directory, "source");
  mkdirSync(source);
  mkdirSync(join(source, "src"));
  mkdirSync(join(source, "tests"));
  writeFileSync(join(source, "src/main.ts"), "export const answer = 41;\n");
  writeFileSync(join(source, "tests/main.test.ts"), "// fixture\n");
  git("init", "--quiet", "--template=");
  git("add", "--all");
  git("commit", "--quiet", "-m", "fixture");
  database = openDatabase(join(directory, "hub.sqlite"));
  root = preparedInputRoot(join(directory, "hub.sqlite"));
  store = createDrizzleRunStore(database.db, undefined, {
    analysisWorkflow: parseAnalysisWorkflow({}),
  });
  planner = createPlanningStore(database.db);
  goalStore = createDrizzleGoalStore(database.db);
  projectId = randomUUID();
  database.db
    .insert(projects)
    .values({
      id: projectId,
      name: "Example",
      workspaceKey: "example",
      createdAt: new Date(),
    })
    .run();
  goalId = goalStore.register(projectId, "goal", definition).goal.id;
});
afterEach(() => {
  database.close();
  rmSync(directory, { recursive: true, force: true });
});
const reserve = () => planner.reserveNext(["example"])!;
function inspectionFixture() {
  const target = {
    key: "research",
    projectId,
    name: "Research detail",
    onDemand: true,
    fingerprint: "a".repeat(64),
    url: "http://127.0.0.1:4321/research",
    timeoutMs: 1000,
    intervalMs: 60000,
    staleAfterMs: 3600000,
    allowWaiting: true,
    activityTimeoutMs: null,
  };
  const services = createDrizzleServiceStore(database.db);
  services.configure([target]);
  const observer = {
    enabledKeys: new Set([target.key]),
    errors: new Set<string>(),
    nextChecks: new Map<string, Date>(),
  };
  planner = createPlanningStore(database.db, undefined, () => observer);
  store = createDrizzleRunStore(database.db, undefined, {}, { getObserverStatus: () => observer });
  return { target, services };
}
const runRow = (taskId: string) =>
  database.db.select().from(runs).where(eq(runs.taskId, taskId)).get()!;
const workRows = () =>
  database.db
    .select()
    .from(tasks)
    .where(and(eq(tasks.goalId, goalId), eq(tasks.kind, "work")))
    .all();
function proposal(request: AnalysisRequest, overrides: Partial<GoalPlan> = {}): GoalPlan {
  const context = JSON.parse(request.instruction.split("\n").at(-1)!);
  return {
    version: 1,
    goalVersion: context.goalVersion,
    inputDigest: context.inputDigest,
    outcome: "work",
    summary: "Improve the calculation",
    evidence: ["src/main.ts returns 41"],
    tasks: [
      {
        title: "Fix calculation",
        instruction: "Return the expected value",
        acceptanceCriteria: "The result is 42 and a test verifies it",
        paths: ["src/main.ts"],
        evidence: ["Existing code returns 41"],
      },
    ],
    ...overrides,
  };
}

test("a coordinator requests only selected evidence, survives reopening, and consumes it once", async () => {
  const { target } = inspectionFixture();
  const plan = reserve();
  expect(
    (await execute(plan.taskId, { outcome: "wait", tasks: [], inspectionKeys: [target.key] }))
      .status,
  ).toBe("succeeded");
  expect(createDrizzleTaskStore(database.db).findById(plan.taskId)?.planningDecision).toMatchObject(
    {
      waitingForInput: false,
      summary: expect.any(String),
    },
  );
  const run = runRow(plan.taskId);
  expect(workRows()).toEqual([]);
  database.close();
  database = openDatabase(join(directory, "hub.sqlite"));
  const services = createDrizzleServiceStore(database.db);
  services.configure([target]);
  expect(services.inspections(target).runIds).toEqual([run.id]);
  const read = vi.fn(async () => ({
    receivedAt: new Date(),
    success: true,
    errorCode: null,
    snapshot: {
      observedAt: new Date().toISOString(),
      processState: "unknown" as const,
      activityState: "unknown" as const,
      lastSuccessAt: null,
      nextExpectedAt: null,
      errorCount: 0,
      summary: "Research only",
      details: "sample_count=12; incomplete_fees=2",
    },
  }));
  const monitor = createServiceObserver({
    targets: [target],
    store: services,
    observe: read,
    report: () => {},
  });
  try {
    monitor.start();
    await vi.waitFor(() =>
      expect(database.db.select().from(serviceInspections).get()?.completedAt).toBeInstanceOf(Date),
    );
    expect(read).toHaveBeenCalledTimes(1);
    expect(services.inspections(target).runIds).toEqual([]);
    expect(services.list(projectId, monitor.getStatus())[0]?.latest?.snapshot?.details).toContain(
      "sample_count=12",
    );
  } finally {
    await monitor.stop();
  }
  const restarted = createServiceObserver({
    targets: [target],
    store: services,
    observe: read,
    report: () => {},
  });
  restarted.start();
  await restarted.stop();
  expect(read).toHaveBeenCalledTimes(1);
});

test.each(["foreign", "changed", "disabled", "periodic", "duplicate", "work"])(
  "invalid evidence selection %s creates no read request or work",
  async (kind) => {
    const { target } = inspectionFixture();
    const plan = reserve();
    const result = await execute(
      plan.taskId,
      {
        outcome: kind === "work" ? "work" : "wait",
        ...(kind === "work" ? {} : { tasks: [] }),
        inspectionKeys:
          kind === "foreign"
            ? ["foreign"]
            : kind === "duplicate"
              ? [target.key, target.key]
              : [target.key],
      },
      () => {
        if (kind === "changed")
          database.db
            .update(serviceTargets)
            .set({ fingerprint: "b".repeat(64) })
            .run();
        if (kind === "disabled")
          database.db.update(serviceTargets).set({ configured: false }).run();
        if (kind === "periodic") database.db.update(serviceTargets).set({ onDemand: false }).run();
      },
    );
    expect(result).toMatchObject({ status: "blocked", errorCode: "invalid_plan" });
    expect(database.db.select().from(serviceInspections).all()).toEqual([]);
    expect(workRows()).toEqual([]);
  },
);

test.each(["pause", "version", "cancel", "configuration", "project"])(
  "accepted evidence requests do not dispatch after %s changes",
  async (kind) => {
    const { target, services } = inspectionFixture();
    const plan = reserve();
    await execute(plan.taskId, { outcome: "wait", tasks: [], inspectionKeys: [target.key] });
    expect(services.inspections(target).runIds).toHaveLength(1);
    if (kind === "pause") goalStore.change(goalId, "pause-inspection", 1, { action: "pause" });
    if (kind === "version")
      goalStore.change(goalId, "edit-inspection", 1, {
        definition: { ...definition, description: "New scope" },
      });
    if (kind === "cancel")
      database.db
        .update(tasks)
        .set({ cancelRequestedAt: new Date() })
        .where(eq(tasks.id, plan.taskId))
        .run();
    if (kind === "configuration") services.configure([{ ...target, fingerprint: "b".repeat(64) }]);
    if (kind === "project") {
      const other = randomUUID();
      database.db
        .insert(projects)
        .values({ id: other, name: "Other", workspaceKey: "other", createdAt: new Date() })
        .run();
      services.configure([{ ...target, projectId: other }]);
    }
    expect(services.inspections(target).runIds).toEqual([]);
  },
);

test("inspection delivery rollback preserves the request and cooldown survives storage recreation", async () => {
  const { target, services } = inspectionFixture();
  const plan = reserve();
  await execute(plan.taskId, { outcome: "wait", tasks: [], inspectionKeys: [target.key] });
  const pending = services.inspections(target).runIds;
  database.client.exec(
    "CREATE TRIGGER reject_receipt BEFORE UPDATE ON service_inspections BEGIN SELECT RAISE(ABORT, 'fixture'); END;",
  );
  const failure = { receivedAt: new Date(), success: false, errorCode: "timeout", snapshot: null };
  expect(() => services.save(target, failure, pending)).toThrow();
  expect(database.db.select().from(serviceObservations).all()).toEqual([]);
  expect(services.inspections(target).runIds).toEqual(pending);
  database.client.exec("DROP TRIGGER reject_receipt");
  services.save(target, failure, pending);
  expect(services.inspections(target).runIds).toEqual([]);
  const next = planner.reserveNext(["example"], new Date(goalStore.findById(goalId).nextCheckAt!))!;
  await execute(next.taskId, { outcome: "wait", tasks: [], inspectionKeys: [target.key] });
  const reopened = createDrizzleServiceStore(database.db);
  expect(reopened.inspections(target).nextCheckAt).toBe(
    failure.receivedAt.getTime() + target.intervalMs,
  );
});

test("changed detail wakes a waiting coordinator; identical detail and a fresh timestamp do not", async () => {
  const { target, services } = inspectionFixture();
  const save = (details: string) =>
    services.save(target, {
      receivedAt: new Date(),
      success: true,
      errorCode: null,
      snapshot: {
        observedAt: new Date().toISOString(),
        processState: "unknown",
        activityState: "unknown",
        lastSuccessAt: null,
        nextExpectedAt: null,
        errorCount: 0,
        summary: "Research",
        details,
      },
    });
  save("count=1");
  await execute(reserve().taskId, { outcome: "wait", tasks: [] });
  const due = new Date(goalStore.findById(goalId).nextCheckAt!);
  save("count=1");
  expect(planner.reserveNext(["example"], due)).toBeNull();
  save("count=2");
  const next = planner.reserveNext(["example"], new Date(goalStore.findById(goalId).nextCheckAt!))!;
  expect(next).not.toBeNull();
  expect(
    readPlanningContext(database.db, next.taskId)?.services[0]?.latest?.snapshot?.details,
  ).toBe("count=2");
});
async function execute(
  taskId: string,
  overrides: Partial<GoalPlan> = {},
  beforeResult?: () => void,
  confirm: AnalysisExecutor["confirmTermination"] = async () => new Date(),
) {
  const executor: AnalysisExecutor = {
    async analyze(request) {
      expect(request.responseMode).toBe("goal-plan");
      expect(request.workflow).toBeUndefined();
      expect(request.planningCriterionIds).toEqual(
        readPlanningContext(database.db, taskId)!.progress!.criteria.map((item) => item.id),
      );
      const supplied = proposal(request, {});
      expect(request.planningIdentity).toEqual({
        goalVersion: supplied.goalVersion,
        inputDigest: supplied.inputDigest,
      });
      const output = JSON.stringify(proposal(request, overrides));
      beforeResult?.();
      return {
        output,
        usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 10 },
      };
    },
    ...(confirm ? { confirmTermination: confirm } : {}),
  };
  return runTask(
    {
      taskId,
      model: "fixture",
      workspace: source,
      timeoutMs: 5000,
      signal: new AbortController().signal,
    },
    store,
    createPreparedExecutor(executor, root),
  );
}

test("the project coordinator saves its model recommendation with the work and claims that model", async () => {
  const modelRouting = {
    models: { luna: "fixture-luna", sol: "fixture-sol", astra: "fixture-astra" },
  };
  store = createDrizzleRunStore(
    database.db,
    undefined,
    { modelRouting },
    { developmentWorkspaceKeys: ["example"] },
  );
  const plan = reserve();
  const result = await execute(plan.taskId, {
    tasks: [
      {
        title: "Resolve ambiguous calculation",
        instruction: "Compare calculation approaches",
        acceptanceCriteria: "The result is 42",
        paths: ["src/main.ts"],
        evidence: ["src/main.ts"],
        model: { tier: "astra", reason: "Several competing explanations need comparison" },
      },
    ],
  });
  expect(result.status).toBe("succeeded");
  expect(runRow(plan.taskId).model).toBe("fixture-sol");
  const work = workRows()[0]!;
  expect(work.plannedWork?.model).toEqual({
    tier: "astra",
    reason: "Several competing explanations need comparison",
  });
  const claimed = store.claim(work.id, "fallback");
  expect(claimed.model).toBe("fixture-astra");
  expect(store.findById(claimed.id)?.steps[0]?.modelReason).toContain(
    "Several competing explanations",
  );
});

test.each([false, true])(
  "new-policy planning cannot create work without load evidence, recovery=%s",
  async (recover) => {
    const plan = reserve();
    const executor: AnalysisExecutor = {
      runtimeSkillVersion: 1,
      async analyze(request) {
        return { output: JSON.stringify(proposal(request)), usage: null };
      },
      confirmTermination: async () => new Date(),
    };
    const selected = recover
      ? {
          ...store,
          finish() {
            throw new Error("Simulated completion crash");
          },
        }
      : store;
    const pending = runTask(
      {
        taskId: plan.taskId,
        model: "fixture",
        workspace: source,
        timeoutMs: 5000,
        signal: new AbortController().signal,
      },
      selected,
      createPreparedExecutor(executor, root),
    );
    if (recover) {
      await expect(pending).rejects.toThrow("Simulated completion crash");
      const row = runRow(plan.taskId);
      expect(row.planResult?.status).toBe("proposed");
      const recovery = createDrizzleRecoveryStore(database.db);
      const accepted = recovery.request(
        {
          taskId: plan.taskId,
          runId: row.id,
          action: "reconcile",
          requestKey: randomUUID(),
          providerGateVersion: null,
        },
        null,
        true,
      );
      await createRecoveryProcessor(
        recovery,
        { confirm: async () => new Date(), cleanup: async () => {} },
        undefined,
        (id) => verifyPreparedResult(database.db, id),
      ).process(accepted.request.id);
    } else
      expect(await pending).toMatchObject({ status: "blocked", errorCode: "unsupported_settings" });
    expect(runRow(plan.taskId)).toMatchObject({
      status: "blocked",
      errorCode: "unsupported_settings",
    });
    expect(workRows()).toHaveLength(0);
  },
);

test("independent SQLite connections reserve one plan and no AI Run", () => {
  const second = openDatabase(join(directory, "hub.sqlite"));
  try {
    const first = reserve();
    expect(first.goalId).toBe(goalId);
    expect(createPlanningStore(second.db).reserveNext(["example"])).toBeNull();
    expect(database.db.select().from(planningCycles).all()).toHaveLength(1);
    expect(database.db.select().from(runs).all()).toEqual([]);
    expect(() =>
      database.db
        .insert(planningCycles)
        .values({
          taskId: randomUUID(),
          goalId,
          goalVersion: 1,
          status: "reserved",
          createdAt: new Date(),
        })
        .run(),
    ).toThrow();
    expect(goalStore.findById(goalId).nextCheckAt).toBeNull();
  } finally {
    second.close();
  }
});

test("a plan creates distinct development tasks once and cannot execute them as read-only analysis", async () => {
  const plan = reserve();
  const outcome = await execute(
    plan.taskId,
    {
      tasks: [
        {
          title: "Implementation",
          instruction: "Fix calculation",
          acceptanceCriteria: "Return 42",
          paths: ["src/main.ts"],
          evidence: ["Wrong value"],
        },
        {
          title: "Regression coverage",
          instruction: "Add verification",
          acceptanceCriteria: "Check 42",
          paths: ["tests/main.test.ts"],
          evidence: ["Test is missing"],
        },
      ],
    },
    undefined,
    async () => {
      expect(runRow(plan.taskId).planResult?.status).toBe("proposed");
      return new Date();
    },
  );
  expect(outcome.status).toBe("succeeded");
  const work = workRows();
  expect(work).toHaveLength(2);
  expect(work[0]).toMatchObject({
    kind: "work",
    goalId,
    goalVersion: 1,
    status: "queued",
    plannedWork: {
      planningTaskId: plan.taskId,
      sourceRevision: git("rev-parse", "HEAD"),
    },
  });
  expect(runRow(plan.taskId)).toMatchObject({
    planResult: {
      status: "applied",
      createdTaskIds: expect.arrayContaining(work.map((task) => task.id)),
    },
    workflowPolicy: null,
  });
  expect(() => store.finish(outcome.runId, outcome)).toThrow();
  expect(workRows()).toHaveLength(2);
  expect(store.claimNext("fixture", ["example"])).toEqual({
    kind: "idle",
    reason: "development_pending",
  });
  expect(() => store.claim(work[0]!.id, "fixture")).toThrow("DEVELOPMENT_EXECUTOR_UNAVAILABLE");
  expect(database.db.select().from(runs).all()).toHaveLength(1);
  expect(reserve()).toBeNull();
});

test.each(["outside", "private", "overlap", "duplicate", "version", "digest", "contradiction"])(
  "rejects a %s plan and retains the proposal for inspection",
  async (kind) => {
    const plan = reserve();
    const overrides: Partial<GoalPlan> =
      kind === "version"
        ? { goalVersion: 9 }
        : kind === "digest"
          ? { inputDigest: "0".repeat(64) }
          : kind === "contradiction"
            ? { outcome: "wait" }
            : {
                tasks: [
                  {
                    title: "Bad scope",
                    instruction: "Do it",
                    acceptanceCriteria: "Verified",
                    paths:
                      kind === "outside"
                        ? ["../outside"]
                        : kind === "private"
                          ? ["src/.npmrc"]
                          : kind === "duplicate"
                            ? ["src/main.ts", "src/main.ts"]
                            : ["src", "src/main.ts"],
                    evidence: ["fixture"],
                  },
                ],
              };
    const result = await execute(plan.taskId, overrides);
    expect(result).toMatchObject({
      status: "blocked",
      errorCode: "invalid_plan",
      result: null,
    });
    expect(runRow(plan.taskId).planResult).toMatchObject({
      status: "rejected",
      proposal: expect.any(String),
    });
    expect(workRows()).toEqual([]);
    expect(reserve()).toBeNull();
  },
);

test("a model completion claim cannot close a finite goal without independent verification", async () => {
  const plan = reserve();
  expect(await execute(plan.taskId, { outcome: "complete", tasks: [] })).toMatchObject({
    status: "blocked",
    errorCode: "verification_required",
  });
  expect(goalStore.findById(goalId).status).toBe("active");
  expect(workRows()).toEqual([]);
});

test("a wait decision does not call AI again when only the check time changes, including after restart", async () => {
  const plan = reserve();
  expect((await execute(plan.taskId, { outcome: "wait", tasks: [] })).status).toBe("succeeded");
  expect(
    createDrizzleTaskStore(database.db)
      .listByProject(projectId)
      .find((task) => task.id === plan.taskId)?.planningDecision,
  ).toMatchObject({
    waitingForInput: true,
    summary: expect.stringMatching(/\S/),
  });
  const due = new Date(goalStore.findById(goalId).nextCheckAt!);
  expect(planner.reserveNext(["example"], new Date(due.getTime() - 1))).toBeNull();
  for (let interval = 0; interval < 21; interval++) {
    expect(
      createPlanningStore(database.db).reserveNext(
        ["example"],
        new Date(due.getTime() + interval * 60000),
      ),
    ).toBeNull();
  }
  expect(database.db.select().from(planningCycles).all()).toHaveLength(1);
  expect(database.db.select().from(runs).all()).toHaveLength(1);
  database.close();
  database = openDatabase(join(directory, "hub.sqlite"));
  expect(
    createPlanningStore(database.db).reserveNext(["example"], new Date(due.getTime() + 86400000)),
  ).toBeNull();
});

test("a new accepted development revision wakes a waiting goal", async () => {
  const plan = reserve();
  await execute(plan.taskId, { outcome: "wait", tasks: [] });
  const due = new Date(goalStore.findById(goalId).nextCheckAt!);
  const id = randomUUID();
  const intent = { id, projectId, source, directory: join(directory, "development") };
  database.db
    .insert(developmentRepositories)
    .values({
      id,
      projectId,
      createdByRunId: runRow(plan.taskId).id,
      intent,
      prepared: {
        ...intent,
        sourceRevision: git("rev-parse", "HEAD"),
        head: "a".repeat(40),
        headTree: "b".repeat(40),
      },
      createdAt: new Date(),
      preparedAt: new Date(),
    })
    .run();
  expect(planner.reserveNext(["example"], due)?.taskId).not.toBe(plan.taskId);
  expect(database.db.select().from(planningCycles).all()).toHaveLength(2);
});

test("a legacy wait without a fingerprint establishes one new baseline, then stops repeated planning", async () => {
  const first = reserve();
  await execute(first.taskId, { outcome: "wait", tasks: [] });
  const row = runRow(first.taskId);
  const input = { ...row.planningInput! };
  delete input.stateFingerprint;
  database.db.update(runs).set({ planningInput: input }).where(eq(runs.id, row.id)).run();
  const second = planner.reserveNext(
    ["example"],
    new Date(goalStore.findById(goalId).nextCheckAt!),
  )!;
  expect(second).not.toBeNull();
  await execute(second.taskId, { outcome: "wait", tasks: [] });
  expect(
    planner.reserveNext(["example"], new Date(goalStore.findById(goalId).nextCheckAt!)),
  ).toBeNull();
  expect(database.db.select().from(runs).all()).toHaveLength(2);
});

test.each(["heartbeat", "state", "stale"])(
  "waiting planner distinguishes service %s from unchanged evidence",
  async (change) => {
    const observer = {
      enabledKeys: new Set(["fixture"]),
      errors: new Set<string>(),
      nextChecks: new Map<string, Date>(),
    };
    planner = createPlanningStore(database.db, undefined, () => observer);
    store = createDrizzleRunStore(
      database.db,
      undefined,
      {},
      { getObserverStatus: () => observer },
    );
    database.db
      .insert(serviceTargets)
      .values({
        key: "fixture",
        projectId,
        name: "Fixture",
        fingerprint: "fixture",
        configured: true,
        intervalMs: 60000,
        staleAfterMs: 600000,
        allowWaiting: true,
        activityTimeoutMs: null,
      })
      .run();
    const observe = (time: Date, stopped = false) =>
      database.db
        .insert(serviceObservations)
        .values({
          id: randomUUID(),
          targetKey: "fixture",
          fingerprint: "fixture",
          receivedAt: time,
          success: true,
          snapshot: {
            observedAt: time.toISOString(),
            processState: stopped ? "stopped" : "running",
            activityState: "working",
            lastSuccessAt: time.toISOString(),
            nextExpectedAt: null,
            errorCount: 0,
            summary: "Fixture",
          },
        })
        .run();
    observe(new Date());
    const plan = reserve();
    await execute(plan.taskId, { outcome: "wait", tasks: [] });
    const due = new Date(goalStore.findById(goalId).nextCheckAt!);
    if (change !== "stale") observe(due, change === "state");
    const next = planner.reserveNext(
      ["example"],
      change === "stale" ? new Date(due.getTime() + 600000) : due,
    );
    if (change === "heartbeat") expect(next).toBeNull();
    else expect(next).toMatchObject({ goalId });
  },
);

test.each(["goal", "source"])(
  "a changed %s rejects a completed proposal without generating work",
  async (kind) => {
    const plan = reserve();
    const result = await execute(plan.taskId, {}, () => {
      if (kind === "goal") goalStore.change(goalId, "pause", 1, { action: "pause" });
      else writeFileSync(join(source, "src/main.ts"), "user change");
    });
    expect(result).toMatchObject({
      status: "blocked",
      errorCode: kind === "goal" ? "goal_changed" : "input_changed",
    });
    expect(runRow(plan.taskId).planResult?.status).toBe("rejected");
    expect(workRows()).toEqual([]);
  },
);

test("a failed task insert rolls back application, while the saved proposal can recover exactly once", async () => {
  const plan = reserve();
  database.client.exec(
    "CREATE TRIGGER fail_work BEFORE INSERT ON tasks WHEN NEW.planned_work IS NOT NULL BEGIN SELECT RAISE(ABORT,'injected failure'); END",
  );
  await expect(execute(plan.taskId)).rejects.toThrow("injected failure");
  const run = runRow(plan.taskId);
  expect(run).toMatchObject({
    status: "running",
    planResult: { status: "proposed" },
    terminationConfirmedAt: null,
  });
  expect(workRows()).toEqual([]);
  expect(planner.findByTask(plan.taskId)?.status).toBe("reserved");
  database.client.exec("DROP TRIGGER fail_work");
  const recovery = createDrizzleRecoveryStore(database.db);
  const request = recovery.request(
    {
      taskId: plan.taskId,
      runId: run.id,
      action: "reconcile",
      requestKey: "recover",
      providerGateVersion: null,
    },
    null,
    true,
  ).request;
  expect(await verifyPreparedResult(database.db, run.id)).toBe(true);
  recovery.complete(request.id, new Date(), true);
  recovery.complete(request.id, new Date(), true);
  expect(workRows()).toHaveLength(1);
  expect(runRow(plan.taskId).planResult?.status).toBe("applied");
});

test.each(["cancel", "goal-edit", "new-work"])(
  "rechecks %s after the proposal is saved and before applying it",
  async (change) => {
    const plan = reserve();
    const outcome = await execute(plan.taskId, {}, undefined, async () => {
      const run = runRow(plan.taskId);
      expect(run.planResult?.status).toBe("proposed");
      if (change === "cancel")
        createDrizzleRecoveryStore(database.db).request(
          {
            taskId: plan.taskId,
            runId: run.id,
            action: "cancel",
            requestKey: "cancel-at-finish",
            providerGateVersion: null,
          },
          run.id,
          true,
        );
      else if (change === "goal-edit")
        goalStore.change(goalId, "edit-at-finish", 1, {
          definition: {
            ...definition,
            description: "Changed during termination",
          },
        });
      else
        database.db
          .insert(tasks)
          .values({
            id: randomUUID(),
            projectId,
            goalId,
            goalVersion: 1,
            instruction: "Another task",
            requestKey: "concurrent-work",
            createdAt: new Date(),
          })
          .run();
      return new Date();
    });
    expect(outcome).toMatchObject({
      status: change === "cancel" ? "cancelled" : "blocked",
      errorCode:
        change === "cancel"
          ? "cancel_requested"
          : change === "goal-edit"
            ? "goal_changed"
            : "work_unresolved",
    });
    expect(workRows().filter((task) => task.plannedWork)).toEqual([]);
    expect(runRow(plan.taskId).planResult?.status).toBe("rejected");
    if (change === "cancel") expect(goalStore.findById(goalId).status).toBe("paused");
  },
);

test("the next plan receives bounded prior results without leaking authentication strings", async () => {
  const first = reserve();
  await execute(first.taskId, {
    outcome: "wait",
    tasks: [],
    summary: "Earlier evidence sk-fixture_secret",
  });
  const due = new Date(goalStore.findById(goalId).nextCheckAt!);
  goalStore.change(goalId, "recheck-with-new-criteria", 1, {
    definition: { ...definition, completionCriteria: "Check additional evidence" },
  });
  const next = planner.reserveNext(["example"], due)!;
  const context = readPlanningContext(database.db, next.taskId)!;
  expect(context.history).toHaveLength(1);
  expect(context.history[0]).toMatchObject({
    id: first.taskId,
    lastRun: {
      status: "succeeded",
      terminationConfirmed: true,
      result: expect.stringContaining("Earlier evidence [REDACTED]"),
    },
  });
  expect(JSON.stringify(context)).not.toContain("sk-fixture_secret");
});

test.each([false, true])(
  "recovery rechecks stored input before applying an unconfirmed plan; source changed=%s",
  async (changed) => {
    const plan = reserve(),
      outcome = await execute(plan.taskId, {}, undefined, async () => null),
      run = runRow(plan.taskId);
    expect(outcome.status).toBe("interrupted");
    expect(workRows()).toEqual([]);
    const identity = {
      kind: "docker" as const,
      engineId: "fixture",
      containerId: "a".repeat(64),
      token: "fixture",
    };
    database.db
      .insert(runExecutions)
      .values({
        runId: run.id,
        sequence: 1,
        containerId: identity.containerId,
        token: identity.token,
        engineId: identity.engineId,
        createdAt: new Date(),
      })
      .run();
    if (changed) writeFileSync(join(source, "src/main.ts"), "user change");
    const recovery = createDrizzleRecoveryStore(database.db);
    const request = recovery.request(
      {
        taskId: plan.taskId,
        runId: run.id,
        action: "reconcile",
        requestKey: "recover",
        providerGateVersion: null,
      },
      null,
      true,
    ).request;
    await createRecoveryProcessor(
      recovery,
      { confirm: async () => new Date(), cleanup: async () => {} },
      (id) => cleanupPreparedRun(database.db, root, id),
      (id) => verifyPreparedResult(database.db, id),
    ).process(request.id);
    expect(runRow(plan.taskId).status).toBe(changed ? "blocked" : "succeeded");
    expect(workRows()).toHaveLength(changed ? 0 : 1);
    expect(existsSync(run.preparedInput!.directory)).toBe(false);
  },
);

test("cancelling a planning task pauses its Goal atomically and repeated requests do not add versions", () => {
  const plan = reserve(),
    recovery = createDrizzleRecoveryStore(database.db);
  const request = {
    taskId: plan.taskId,
    runId: null,
    action: "cancel" as const,
    requestKey: "cancel",
    providerGateVersion: null,
  };
  recovery.request(request, null, true);
  recovery.request(request, null, true);
  expect(goalStore.findById(goalId)).toMatchObject({
    status: "paused",
    version: 2,
  });
  expect(reserve()).toBeNull();
  goalStore.change(goalId, "resume", 2, { action: "resume" });
  const next = reserve();
  expect(next.taskId).not.toBe(plan.taskId);
  expect(planner.findByTask(plan.taskId)).toMatchObject({
    status: "rejected",
    reason: "goal_changed",
  });
});

test("an older plan reservation is retired only after its execution is confirmed stopped", () => {
  const plan = reserve(),
    run = store.claim(plan.taskId, "fixture");
  goalStore.change(goalId, "edit", 1, {
    definition: { ...definition, description: "New goal" },
  });
  expect(reserve()).toBeNull();
  store.finish(run.id, {
    status: "failed",
    result: null,
    usage: null,
    errorCode: "transient",
    terminationConfirmedAt: new Date(),
  });
  expect(reserve()?.taskId).not.toBe(plan.taskId);
  expect(planner.findByTask(plan.taskId)?.status).toBe("rejected");
});

test("a CLI-style cancellation of an active planning Run also pauses its Goal", () => {
  const plan = reserve(),
    run = store.claim(plan.taskId, "fixture");
  expect(store.requestStop(run.id, "user_cancel")).toBe("user_cancel");
  store.requestStop(run.id, "user_cancel");
  expect(goalStore.findById(goalId)).toMatchObject({
    status: "paused",
    version: 2,
  });
  expect(reserve()).toBeNull();
});

test("explicit retry of a rejected proposal retains the earlier Run's evidence and the same Task budget", async () => {
  const plan = reserve();
  const invalid = await execute(plan.taskId, { inputDigest: "0".repeat(64) });
  const recovery = createDrizzleRecoveryStore(database.db);
  const request = recovery.request(
    {
      taskId: plan.taskId,
      runId: invalid.runId,
      action: "resume",
      requestKey: "retry",
      providerGateVersion: null,
    },
    null,
    true,
  ).request;
  recovery.complete(request.id, new Date());
  const result = await execute(plan.taskId);
  expect(result.status).toBe("succeeded");
  expect(
    database.db.select().from(runs).where(eq(runs.id, invalid.runId)).get()?.planResult?.status,
  ).toBe("rejected");
  expect(database.db.select().from(runs).where(eq(runs.id, result.runId)).get()).toMatchObject({
    attempt: 2,
    planResult: { status: "applied" },
  });
  expect(database.db.select().from(planningCycles).all()).toHaveLength(1);
  expect(workRows()).toHaveLength(1);
});

test("a mistyped criterion is replanned automatically on the same Task without accepting the rejected work", async () => {
  const plan = reserve();
  const owner = acquireExecutionOwner(database.db);
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    store = createDrizzleRunStore(database.db, owner.token, {
      automaticRecovery: defaultRetryPolicy,
    });
    const recovery = createDrizzleRecoveryStore(database.db, owner.token);
    const automatic = createAutomaticRecovery({
      db: database.db,
      ownerToken: owner.token,
      policy: defaultRetryPolicy,
      workspaceKeys: ["example"],
      recovery,
      random: () => 0,
    });
    const invalid = await execute(plan.taskId, {
      tasks: [
        {
          title: "Fix",
          instruction: "Return 42",
          acceptanceCriteria: "Returns 42",
          paths: ["src/main.ts"],
          evidence: ["Returns 41"],
          criterionIds: ["f".repeat(64)],
        },
      ],
    });
    expect(invalid).toMatchObject({ status: "waiting_retry", errorCode: "plan_criteria_invalid" });
    expect(workRows()).toHaveLength(0);
    automatic.tick();
    const waiting = database.db.select().from(tasks).where(eq(tasks.id, plan.taskId)).get()!;
    expect(waiting.retryState?.reason).toBe("retry_scheduled");
    vi.setSystemTime(new Date(waiting.retryState!.nextAttemptAt!));
    automatic.tick();
    const criterionId = readPlanningContext(database.db, plan.taskId)!.progress!.criteria[0]!.id;
    const result = await execute(plan.taskId, {
      tasks: [
        {
          title: "Fix",
          instruction: "Return 42",
          acceptanceCriteria: "Returns 42",
          paths: ["src/main.ts"],
          evidence: ["Returns 41"],
          criterionIds: [criterionId],
        },
      ],
    });
    expect(result.status).toBe("succeeded");
    expect(workRows()).toHaveLength(1);
    expect(workRows()[0]!.plannedWork?.criterionIds).toEqual([criterionId]);
    expect(database.db.select().from(runs).where(eq(runs.id, invalid.runId)).get()).toMatchObject({
      errorCode: "plan_criteria_invalid",
      planResult: { status: "rejected" },
    });
    expect(database.db.select().from(runs).where(eq(runs.id, result.runId)).get()?.attempt).toBe(2);
    expect(
      database.db.select().from(tasks).where(eq(tasks.id, plan.taskId)).get()?.retryState?.retries,
    ).toBe(1);
    expect(database.db.select().from(planningCycles).all()).toHaveLength(1);
  } finally {
    vi.useRealTimers();
    owner.release();
  }
});

test("unresolved or cancelled work cannot be renamed through a new plan even after a Goal edit", async () => {
  const plan = reserve();
  await execute(plan.taskId);
  const work = workRows()[0]!;
  createDrizzleRecoveryStore(database.db).request(
    {
      taskId: work.id,
      runId: null,
      action: "cancel",
      requestKey: "cancel",
      providerGateVersion: null,
    },
    null,
    true,
  );
  goalStore.change(goalId, "edit", 1, {
    definition: { ...definition, description: "Rename everything" },
  });
  const next = reserve();
  expect(next.goalId).toBe(goalId);
  const outcome = await execute(next.taskId);
  expect(outcome.status).toBe("succeeded");
  expect(runRow(next.taskId).planResult).toMatchObject({
    reason: "suppressed_work",
    createdTaskIds: [],
    suppressed: [{ blockedByTaskIds: [work.id] }],
  });
  expect(workRows()).toHaveLength(1);
  const another = goalStore.register(projectId, "other", definition).goal;
  expect(reserve()?.goalId).toBe(another.id);
});

test("a manual pending task on the same Goal prevents a new plan from bypassing existing work", () => {
  database.db
    .insert(tasks)
    .values({
      id: randomUUID(),
      projectId,
      goalId,
      goalVersion: 1,
      instruction: "Existing",
      requestKey: "old",
      createdAt: new Date(),
    })
    .run();
  expect(reserve()).toBeNull();
  expect(database.db.select().from(planningCycles).all()).toEqual([]);
});

const proposedWork = (paths: string[], title = "A new title") => ({
  title,
  instruction: "Improve the selected behavior",
  paths,
  acceptanceCriteria: "A regression test proves the behavior",
  evidence: ["Observed in the example"],
});
async function terminalWork(
  status: "cancelled" | "failed" | "blocked" = "cancelled",
  paths = ["src/main.ts"],
) {
  await execute(reserve().taskId, { tasks: [proposedWork(paths)] });
  const work = workRows()[0]!;
  if (status === "cancelled")
    createDrizzleRecoveryStore(database.db).request(
      {
        taskId: work.id,
        runId: null,
        action: "cancel",
        requestKey: "cancel-work",
        providerGateVersion: null,
      },
      null,
      true,
    );
  else {
    database.db
      .update(tasks)
      .set({
        status,
        retryState: {
          ...initialRetryState(defaultRetryPolicy),
          retries: 2,
          totalRunMs: 12000,
          consecutiveErrors: 2,
          lastError: "transient",
        },
      })
      .where(eq(tasks.id, work.id))
      .run();
    database.db
      .insert(runs)
      .values({
        id: randomUUID(),
        taskId: work.id,
        attempt: 1,
        goalVersion: 1,
        instanceId: "fixture",
        status,
        model: "fixture",
        effort: "medium",
        startedAt: new Date(Date.now() - 12000),
        lastActivityAt: new Date(),
        finishedAt: new Date(),
        terminationConfirmedAt: new Date(),
        errorCode: "transient",
      })
      .run();
  }
  return database.db.select().from(tasks).where(eq(tasks.id, work.id)).get()!;
}

test.each(["cancelled", "failed", "blocked"] as const)(
  "%s work suppresses its paths while allowing an unrelated task without resetting its limits",
  async (status) => {
    const original = await terminalWork(status);
    const plan = reserve();
    expect(readPlanningContext(database.db, plan.taskId)).toMatchObject({
      suppressedWorkCount: 1,
      suppressedWork: [{ taskId: original.id, status, paths: ["src/main.ts"] }],
    });
    const result = await execute(plan.taskId, {
      tasks: [
        proposedWork(["src/main.ts"], "Same title"),
        proposedWork(["tests/main.test.ts"], "Same title"),
      ],
    });
    expect(result.status).toBe("succeeded");
    expect(result.result?.match(/기존 문제로 생성 제외/g)).toHaveLength(1);
    expect(workRows()).toHaveLength(2);
    expect(workRows().find((task) => task.id !== original.id)?.plannedWork?.paths).toEqual([
      "tests/main.test.ts",
    ]);
    expect(workRows().find((task) => task.id === original.id)).toEqual(original);
    expect(runRow(plan.taskId).planResult).toMatchObject({
      reason: "work_with_suppression",
      createdTaskIds: [expect.any(String)],
      suppressed: [
        {
          proposalIndex: 0,
          blockedByTaskIds: [original.id],
          totalBlockingTasks: 1,
        },
      ],
    });
  },
);

test.each(
  [
    ["src/main.ts"],
    ["src"],
    ["src/main.ts/child"],
    ["src/MAIN.ts"],
    ["src/main.ts", "tests/new.ts"],
  ].map((paths) => ({ paths })),
)("changing title or target shape cannot bypass a cancelled problem: %j", async ({ paths }) => {
  const original = await terminalWork();
  const plan = reserve(),
    result = await execute(plan.taskId, { tasks: [proposedWork(paths)] });
  expect(result.status).toBe("succeeded");
  expect(workRows()).toEqual([original]);
  expect(runRow(plan.taskId).planResult).toMatchObject({
    reason: "suppressed_work",
    createdTaskIds: [],
    suppressed: [{ blockedByTaskIds: [original.id] }],
  });
  expect(goalStore.findById(goalId).nextCheckAt).not.toBeNull();
  expect(reserve()).toBeNull();
});

test("Unicode-equivalent paths are suppressed but similar sibling names are allowed", async () => {
  const original = await terminalWork("cancelled", ["src/café"]);
  const plan = reserve();
  await execute(plan.taskId, {
    tasks: [proposedWork(["src/cafe\u0301/new.ts"]), proposedWork(["src/café-other/new.ts"])],
  });
  expect(workRows()).toHaveLength(2);
  expect(workRows().find((task) => task.id !== original.id)?.plannedWork?.paths).toEqual([
    "src/café-other/new.ts",
  ]);
});

test("source changes and goal edits do not release a cancelled problem", async () => {
  const original = await terminalWork();
  writeFileSync(join(source, "src/main.ts"), "export const answer = 43;\n");
  git("add", "--all");
  git("commit", "--quiet", "-m", "another change");
  goalStore.change(goalId, "edit-problem", 1, {
    definition: { ...definition, description: "A different description" },
  });
  const plan = reserve();
  await execute(plan.taskId);
  expect(workRows()).toEqual([original]);
  expect(runRow(plan.taskId).planResult?.reason).toBe("suppressed_work");
});

test("server suppression includes cancelled work older than the prompt's recent history", async () => {
  const original = await terminalWork();
  for (let index = 0; index < 25; index++)
    database.db
      .insert(tasks)
      .values({
        id: randomUUID(),
        projectId,
        goalId,
        goalVersion: 1,
        instruction: `Historical ${index}`,
        requestKey: `history-${index}`,
        status: "succeeded",
        createdAt: new Date(Date.now() + index + 1),
      })
      .run();
  const plan = reserve(),
    context = readPlanningContext(database.db, plan.taskId)!;
  expect(context.history.some((task) => task.id === original.id)).toBe(false);
  expect(context.suppressedWork).toEqual([expect.objectContaining({ taskId: original.id })]);
  await execute(plan.taskId);
  expect(runRow(plan.taskId).planResult?.createdTaskIds).toEqual([]);
  expect(workRows().filter((task) => task.status === "cancelled")).toHaveLength(1);
});

test("the prompt may omit held problems but the server still enforces every one", async () => {
  const original = await terminalWork();
  for (let index = 0; index < 20; index++) {
    const id = randomUUID();
    database.db
      .insert(tasks)
      .values({
        ...original,
        id,
        requestKey: id,
        createdAt: new Date(original.createdAt.getTime() - index - 1),
        plannedWork: {
          ...original.plannedWork!,
          paths: [`src/older-${index}.ts`],
        },
      })
      .run();
  }
  const plan = reserve(),
    context = readPlanningContext(database.db, plan.taskId)!;
  expect(context.suppressedWork).toHaveLength(20);
  expect(context.suppressedWorkCount).toBe(21);
  expect(context.suppressedWork.some((item) => item.taskId === original.id)).toBe(false);
  await execute(plan.taskId);
  expect(runRow(plan.taskId).planResult).toMatchObject({
    createdTaskIds: [],
    suppressed: [{ blockedByTaskIds: [original.id] }],
  });
});

test("a recovery arriving during planning rejects stale work and replans only after it settles", async () => {
  const original = await terminalWork("failed"),
    prior = runRow(original.id),
    plan = reserve();
  const outcome = await execute(
    plan.taskId,
    { tasks: [proposedWork(["tests/main.test.ts"])] },
    () => {
      database.client
        .prepare(
          "INSERT INTO recovery_requests (id,task_id,run_id,request_key,action,status,created_at) VALUES ('late',?,?,'late','reconcile','pending',?)",
        )
        .run(original.id, prior.id, Date.now());
    },
  );
  expect(outcome).toMatchObject({
    status: "blocked",
    errorCode: "work_unresolved",
  });
  expect(workRows()).toEqual([original]);
  expect(runRow(plan.taskId).planResult?.status).toBe("rejected");
  const rejected = runRow(plan.taskId);
  const owner = acquireExecutionOwner(database.db);
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    store = createDrizzleRunStore(database.db, owner.token, {
      automaticRecovery: defaultRetryPolicy,
    });
    const automatic = createAutomaticRecovery({
      db: database.db,
      ownerToken: owner.token,
      policy: defaultRetryPolicy,
      workspaceKeys: ["example"],
      recovery: createDrizzleRecoveryStore(database.db, owner.token),
      random: () => 0,
    });
    automatic.tick();
    expect(database.db.select().from(tasks).where(eq(tasks.id, plan.taskId)).get()?.status).toBe(
      "blocked",
    );
    database.client.exec("UPDATE recovery_requests SET status = 'completed' WHERE id = 'late'");
    database.db.update(tasks).set({ status: "succeeded" }).where(eq(tasks.id, original.id)).run();
    automatic.tick();
    const waiting = database.db.select().from(tasks).where(eq(tasks.id, plan.taskId)).get()!;
    expect(waiting.retryState?.reason).toBe("retry_scheduled");
    vi.setSystemTime(new Date(waiting.retryState!.nextAttemptAt!));
    automatic.tick();
    const fresh = await execute(plan.taskId, {
      tasks: [
        {
          ...proposedWork(["tests/main.test.ts"]),
          title: "Fresh plan after recovery",
          instruction: "Use the recovered result",
        },
      ],
    });
    expect(fresh.status).toBe("succeeded");
    expect(workRows()).toHaveLength(2);
    expect(workRows().find((item) => item.id !== original.id)?.plannedWork?.title).toBe(
      "Fresh plan after recovery",
    );
    expect(
      database.db.select().from(runs).where(eq(runs.id, rejected.id)).get()?.planResult?.status,
    ).toBe("rejected");
    expect(database.db.select().from(runs).where(eq(runs.id, fresh.runId)).get()).toMatchObject({
      attempt: 2,
      planResult: { status: "applied" },
    });
    expect(
      database.db.select().from(tasks).where(eq(tasks.id, plan.taskId)).get()?.retryState?.retries,
    ).toBe(1);
  } finally {
    vi.useRealTimers();
    owner.release();
  }
});

test("three consecutive suppressed proposals stop a pointless planning loop", async () => {
  await terminalWork();
  for (let index = 0; index < 3; index++) {
    database.db.update(goals).set({ nextCheckAt: null }).where(eq(goals.id, goalId)).run();
    const plan = reserve(),
      outcome = await execute(plan.taskId);
    expect(outcome.status).toBe(index === 2 ? "blocked" : "succeeded");
    if (index === 2)
      expect(runRow(plan.taskId).planResult).toMatchObject({
        reason: "planning_no_progress",
        suppressed: [{ totalBlockingTasks: 1 }],
      });
  }
  expect(reserve()).toBeNull();
  expect(workRows()).toHaveLength(1);
});

test("unconfirmed terminal work holds all planning instead of permitting unrelated calls", async () => {
  const original = await terminalWork("failed");
  database.db
    .update(runs)
    .set({ terminationConfirmedAt: null })
    .where(eq(runs.taskId, original.id))
    .run();
  expect(reserve()).toBeNull();
  expect(readPlanningWork(database.db, goalId).unresolved).toBe(true);
  expect(workRows()).toEqual([original]);
});

test("a pending recovery keeps planning held until the recovery is resolved", async () => {
  const original = await terminalWork("failed"),
    prior = runRow(original.id);
  database.client
    .prepare(
      "INSERT INTO recovery_requests (id,task_id,run_id,request_key,action,status,created_at) VALUES ('pending',?,?,'pending','reconcile','pending',?)",
    )
    .run(original.id, prior.id, Date.now());
  expect(reserve()).toBeNull();
  database.client.exec("UPDATE recovery_requests SET status = 'completed' WHERE id = 'pending'");
  expect(reserve().goalId).toBe(goalId);
});

test("scope exclusion without an attempt can be planned again after expansion while the old task remains cancelled", async () => {
  await execute(reserve().taskId);
  const original = workRows()[0]!;
  goalStore.change(goalId, "narrow", 1, {
    definition: { ...definition, allowedPaths: ["tests"] },
  });
  goalStore.change(goalId, "expand", 2, { definition });
  const plan = reserve();
  await execute(plan.taskId);
  expect(workRows()).toHaveLength(2);
  expect(workRows().find((task) => task.id === original.id)).toMatchObject({
    status: "cancelled",
    cancelRequestedAt: null,
    goalReview: { decision: "excluded" },
  });
  expect(runRow(plan.taskId).planResult?.createdTaskIds).toHaveLength(1);
});

test("scope exclusion after a failed attempt cannot reset task limits through a new plan", async () => {
  const original = await terminalWork("failed");
  goalStore.change(goalId, "narrow-failed", 1, {
    definition: { ...definition, allowedPaths: ["tests"] },
  });
  goalStore.change(goalId, "expand-failed", 2, { definition });
  const plan = reserve();
  await execute(plan.taskId);
  expect(workRows()).toHaveLength(1);
  expect(workRows()[0]).toMatchObject({
    status: "cancelled",
    retryState: original.retryState,
  });
  expect(runRow(plan.taskId).planResult?.reason).toBe("suppressed_work");
});

test("a successful source change cannot hide a malformed legacy work scope", async () => {
  const original = await terminalWork();
  database.db
    .update(tasks)
    .set({ plannedWork: { ...original.plannedWork!, paths: [] } })
    .where(eq(tasks.id, original.id))
    .run();
  expect(reserve()).toBeNull();
});

test("suppressed and unrelated proposals commit together, or leave the saved proposal recoverable", async () => {
  const original = await terminalWork();
  const plan = reserve();
  database.client.exec(
    "CREATE TRIGGER fail_unrelated_work BEFORE INSERT ON tasks WHEN NEW.planned_work IS NOT NULL BEGIN SELECT RAISE(ABORT, 'injected'); END",
  );
  await expect(
    execute(plan.taskId, {
      tasks: [proposedWork(["src/main.ts"]), proposedWork(["tests/main.test.ts"])],
    }),
  ).rejects.toThrow("injected");
  expect(workRows()).toEqual([original]);
  expect(runRow(plan.taskId).planResult?.status).toBe("proposed");
  database.client.exec("DROP TRIGGER fail_unrelated_work");
  const recovery = createDrizzleRecoveryStore(database.db);
  const request = recovery.request(
    {
      taskId: plan.taskId,
      runId: runRow(plan.taskId).id,
      requestKey: "recover-suppression",
      action: "reconcile",
      providerGateVersion: null,
    },
    null,
    true,
  ).request;
  expect(await verifyPreparedResult(database.db, runRow(plan.taskId).id)).toBe(true);
  recovery.complete(request.id, new Date(), true);
  recovery.complete(request.id, new Date(), true);
  expect(workRows()).toHaveLength(2);
  expect(runRow(plan.taskId).planResult).toMatchObject({
    status: "applied",
    reason: "work_with_suppression",
    suppressed: [{ blockedByTaskIds: [original.id] }],
  });
});

test("planning respects project budgets without allocating a Run or resetting a failed cycle", async () => {
  createProjectBudgetStore(database.db).change(projectId, 0, {
    windowMs: 600000,
    maxCalls: 1,
    maxRunMs: 60000,
  });
  const plan = reserve();
  await execute(plan.taskId, { outcome: "wait", tasks: [] });
  expect(planner.reserveNext(["example"], new Date(Date.now() + 60001))).toBeNull();
  expect(database.db.select().from(runs).all()).toHaveLength(1);
});

test("renamed proposals against the same unchanged code are suppressed and repeated non-progress is bounded", async () => {
  const first = reserve();
  await execute(first.taskId);
  // Stand in for the later development stage; this test checks planning identity, not code execution.
  database.db
    .update(tasks)
    .set({ status: "succeeded" })
    .where(eq(tasks.id, workRows()[0]!.id))
    .run();
  for (let n = 0; n < 3; n++) {
    database.db.update(goals).set({ nextCheckAt: null }).where(eq(goals.id, goalId)).run();
    const next = reserve();
    const outcome = await execute(next.taskId, {
      tasks: [
        {
          title: `Renamed ${n}`,
          instruction: "Different wording",
          acceptanceCriteria: "42",
          paths: ["src/main.ts"],
          evidence: ["Same code"],
        },
      ],
    });
    expect(outcome.status).toBe(n === 2 ? "blocked" : "succeeded");
    if (n === 2) expect(outcome.errorCode).toBe("planning_no_progress");
  }
  expect(workRows()).toHaveLength(1);
  expect(reserve()).toBeNull();
});

test("planning assigns and persists a specialist, reusing its immutable mission across tasks", async () => {
  const plan = reserve();
  const agent = { key: "backend", name: "백엔드 개발", mission: "계산과 경계 조건을 검증합니다." };
  const outcome = await execute(plan.taskId, {
    tasks: [
      {
        title: "Implementation",
        instruction: "Return 42",
        acceptanceCriteria: "Return 42",
        paths: ["src/main.ts"],
        evidence: ["Wrong value"],
        agent,
      },
      {
        title: "Regression",
        instruction: "Test 42",
        acceptanceCriteria: "Test passes",
        paths: ["tests/main.test.ts"],
        evidence: ["Missing test"],
        agent: {
          ...agent,
          name: "Do not overwrite",
          mission: "New text must not rewrite the stored role",
        },
      },
    ],
  });
  expect(outcome.status).toBe("succeeded");
  const work = workRows();
  expect(work).toHaveLength(2);
  const role = work[0]!.plannedWork!.agent!;
  expect(role).toMatchObject(agent);
  expect(role.id).toMatch(/^[a-f0-9]{64}$/);
  expect(work[1]!.plannedWork!.agent).toEqual(role);
  const reopened = openDatabase(join(directory, "hub.sqlite"));
  try {
    expect(readGoalAgents(reopened.db, goalId)).toEqual([role]);
    expect(readProjectAgents(reopened.db, projectId).agents).toMatchObject([
      { ...agent, taskCount: 2, completedTasks: 0, runningTasks: 0 },
    ]);
    expect(readProjectAgents(reopened.db, randomUUID()).agents).toEqual([]);
  } finally {
    reopened.close();
  }
  const nextPlanId = randomUUID();
  database.db
    .insert(tasks)
    .values({
      id: nextPlanId,
      projectId,
      goalId,
      goalVersion: 1,
      kind: "planning",
      instruction: "Next plan",
      requestKey: nextPlanId,
      createdAt: new Date(),
    })
    .run();
  database.db
    .insert(planningCycles)
    .values({
      taskId: nextPlanId,
      goalId,
      goalVersion: 1,
      status: "reserved",
      createdAt: new Date(),
    })
    .run();
  expect(readPlanningContext(database.db, nextPlanId)?.agents).toEqual([role]);
  const saved = readGoalAgents(database.db, goalId);
  expect(() => store.finish(outcome.runId, outcome)).toThrow();
  expect(readGoalAgents(database.db, goalId)).toEqual(saved);
});

test.each(["invalid key", "uppercase", "blank", "extra permissions"])(
  "invalid specialist proposal is rejected atomically: %s",
  async (kind) => {
    const plan = reserve();
    const agent = { key: "backend", name: "Backend", mission: "Implement and verify" };
    if (kind === "invalid key") agent.key = "../escape";
    if (kind === "uppercase") agent.key = "Constructor";
    if (kind === "blank") agent.mission = "  ";
    const outcome = await execute(plan.taskId, {
      tasks: [
        {
          title: "Implementation",
          instruction: "Return 42",
          acceptanceCriteria: "Return 42",
          paths: ["src/main.ts"],
          evidence: ["Wrong value"],
          agent:
            kind === "extra permissions"
              ? ({ ...agent, permissions: "all" } as typeof agent)
              : agent,
        },
      ],
    });
    expect(outcome).toMatchObject({ status: "blocked", errorCode: "invalid_plan" });
    expect(workRows()).toHaveLength(0);
    expect(readGoalAgents(database.db, goalId)).toEqual([]);
  },
);

test.each([
  { reuse: true, foreign: false },
  { reuse: false, foreign: false },
  { reuse: false, foreign: true },
])(
  "full specialist roster enforces its limit before retrying reference errors: %j",
  async ({ reuse, foreign }) => {
    const { assignedAgent } = await import("../../src/modules/goals/agent-roles.js");
    for (let index = 0; index < 8; index++) {
      const id = randomUUID();
      database.db
        .insert(tasks)
        .values({
          id,
          projectId,
          goalId,
          goalVersion: 1,
          kind: "work",
          status: "succeeded",
          instruction: "Historical work",
          requestKey: id,
          createdAt: new Date(),
          plannedWork: {
            planningTaskId: randomUUID(),
            problemKey: `historical-${index}`,
            sourceRevision: "a".repeat(40),
            sourceDigest: "b".repeat(64),
            title: "Historical work",
            paths: [`src/old-${index}.ts`],
            acceptanceCriteria: "Verified",
            evidence: ["Fixture history"],
            agent: assignedAgent(goalId, {
              key: `role-${index}`,
              name: `Role ${index}`,
              mission: "Existing specialist mission",
            }),
          },
        })
        .run();
    }
    const plan = reserve();
    expect(readPlanningContext(database.db, plan.taskId)?.agents).toHaveLength(8);
    const outcome = await execute(plan.taskId, {
      tasks: [
        {
          title: "Implementation",
          instruction: "Return 42",
          acceptanceCriteria: "Return 42",
          paths: ["src/main.ts"],
          evidence: ["Wrong value"],
          agent: {
            key: reuse ? "role-0" : "new-role",
            name: "Proposed",
            mission: "Proposed mission",
          },
          ...(foreign ? { criterionIds: ["f".repeat(64)] } : {}),
        },
      ],
    });
    expect(outcome.status).toBe(reuse ? "succeeded" : "blocked");
    expect(workRows()).toHaveLength(reuse ? 9 : 8);
    expect(readGoalAgents(database.db, goalId)).toHaveLength(8);
    if (reuse)
      expect(workRows().find((task) => task.status === "queued")!.plannedWork!.agent!.mission).toBe(
        "Existing specialist mission",
      );
    else expect(outcome.errorCode).toBe("invalid_plan");
  },
);

test("coordinator links remaining criteria to distinct specialists and persists the exact Goal text", async () => {
  goalStore.change(goalId, "two-criteria", 1, {
    definition: { ...definition, completionCriteria: "Return 42\nRegression test proves 42" },
  });
  const plan = reserve();
  const context = readPlanningContext(database.db, plan.taskId)!;
  const ids = context.progress!.criteria.map((item) => item.id);
  expect(context.progress).toMatchObject({
    verifiedCount: 0,
    criteria: [{ status: "pending" }, { status: "pending" }],
  });
  const result = await execute(plan.taskId, {
    tasks: ids.map((id, index) => ({
      title: index ? "Test the answer" : "Implement the answer",
      instruction: "Advance the assigned condition",
      acceptanceCriteria: index ? "Test proves 42" : "Return 42",
      paths: [index ? "tests/main.test.ts" : "src/main.ts"],
      evidence: ["Prepared code lacks this behavior"],
      criterionIds: [id],
      agent: {
        key: index ? "testing" : "implementation",
        name: index ? "검증 담당" : "구현 담당",
        mission: "Complete the assigned criterion",
      },
    })),
  });
  expect(result.status).toBe("succeeded");
  const work = workRows();
  expect(work).toHaveLength(2);
  expect(work.map((item) => item.plannedWork!.criterionIds![0]).sort()).toEqual([...ids].sort());
  expect(new Set(work.map((item) => item.plannedWork!.agent!.id)).size).toBe(2);
  for (const task of work)
    expect(task.plannedWork!.goalCriteria?.map((item) => item.text)).toEqual([
      "Return 42",
      "Regression test proves 42",
    ]);
  const { readGoalProgress } = await import("../../src/modules/goals/goal-progress.js");
  expect(readGoalProgress(database.db, goalId)).toMatchObject({
    verifiedCount: 0,
    criteria: [
      { status: "queued", taskId: expect.any(String) },
      { status: "queued", taskId: expect.any(String) },
    ],
  });
});

test.each(["foreign", "duplicate"])(
  "invalid criterion binding rejects the entire plan: %s",
  async (kind) => {
    const plan = reserve();
    const id = readPlanningContext(database.db, plan.taskId)!.progress!.criteria[0]!.id;
    const result = await execute(plan.taskId, {
      tasks: [
        {
          title: "Change answer",
          instruction: "Return 42",
          acceptanceCriteria: "Return 42",
          paths: ["src/main.ts"],
          evidence: ["Returns 41"],
          criterionIds: kind === "foreign" ? ["f".repeat(64)] : [id, id],
        },
      ],
    });
    expect(result).toMatchObject({
      status: kind === "foreign" ? "waiting_retry" : "blocked",
      errorCode: kind === "foreign" ? "plan_criteria_invalid" : "invalid_plan",
    });
    expect(workRows()).toHaveLength(0);
  },
);

test("a blocked condition cannot be renamed onto different paths while an independent condition proceeds", async () => {
  goalStore.change(goalId, "separate-conditions", 1, {
    definition: {
      ...definition,
      completionCriteria: "Exchange credentials verified\nLocal calculation documented",
    },
  });
  const original = await terminalWork("blocked");
  const { goalCriteria } = await import("../../src/modules/goals/goal-criteria.js");
  const ids = goalCriteria(goalId, goalStore.findById(goalId).definition).map((item) => item.id);
  database.db
    .update(tasks)
    .set({ plannedWork: { ...original.plannedWork!, criterionIds: [ids[0]!] } })
    .where(eq(tasks.id, original.id))
    .run();
  const preserved = database.db.select().from(tasks).where(eq(tasks.id, original.id)).get();
  const plan = reserve();
  expect(readPlanningContext(database.db, plan.taskId)!.suppressedWork[0]!.criterionIds).toEqual([
    ids[0],
  ]);
  const result = await execute(plan.taskId, {
    tasks: [
      { ...proposedWork(["tests/main.test.ts"], "Bypass held work"), criterionIds: [ids[0]!] },
      {
        ...proposedWork(["tests/independent.test.ts"], "Independent calculation"),
        criterionIds: [ids[1]!],
      },
    ],
  });
  expect(result.status).toBe("succeeded");
  const added = workRows().filter((task) => task.id !== original.id);
  expect(added).toHaveLength(1);
  expect(added[0]!.plannedWork!.criterionIds).toEqual([ids[1]]);
  expect(runRow(plan.taskId).planResult).toMatchObject({
    reason: "work_with_suppression",
    suppressed: [{ blockedByTaskIds: [original.id] }],
  });
  expect(database.db.select().from(tasks).where(eq(tasks.id, original.id)).get()).toEqual(
    preserved,
  );
});

test("rejects tasks sharing a completion condition even when their paths are disjoint", async () => {
  const plan = reserve();
  const id = readPlanningContext(database.db, plan.taskId)!.progress!.criteria[0]!.id;
  const result = await execute(plan.taskId, {
    tasks: [
      { ...proposedWork(["src/main.ts"]), criterionIds: [id] },
      { ...proposedWork(["tests/main.test.ts"]), criterionIds: [id] },
    ],
  });
  expect(result).toMatchObject({ status: "blocked", errorCode: "invalid_plan" });
  expect(workRows()).toHaveLength(0);
});
