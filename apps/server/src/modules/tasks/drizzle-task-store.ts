import { and, asc, desc, eq, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { openDatabase } from "../../db/connection.js";
import { tasks, taskReleases, planningCycles, runs, serviceInspections } from "../../db/schema.js";
import type { TaskStore } from "./create-task.js";

const priorRelease = alias(taskReleases, "prior_release");
const nextRelease = alias(taskReleases, "next_release");

export function createDrizzleTaskStore(db: ReturnType<typeof openDatabase>["db"]): TaskStore {
  function readTasks(condition: SQL) {
    const rows = db
      .select({
        task: tasks,
        previousTaskId: priorRelease.sourceTaskId,
        nextTaskId: nextRelease.newTaskId,
        summary: sql<
          string | null
        >`case when ${runs.id} is not null then substr(coalesce(${runs.result}, ''), 1, 240) end`,
        waitingForInput: sql<
          number | null
        >`(${planningCycles.reason} = 'wait' and not exists (select 1 from ${serviceInspections} where ${serviceInspections.runId} = ${runs.id}))`,
      })
      .from(tasks)
      .leftJoin(priorRelease, eq(priorRelease.newTaskId, tasks.id))
      .leftJoin(nextRelease, eq(nextRelease.sourceTaskId, tasks.id))
      .leftJoin(
        planningCycles,
        and(
          eq(planningCycles.taskId, tasks.id),
          eq(planningCycles.status, "applied"),
          eq(tasks.kind, "planning"),
          eq(tasks.status, "succeeded"),
        ),
      )
      .leftJoin(runs, eq(runs.id, planningCycles.resultRunId))
      .where(condition)
      .orderBy(desc(tasks.createdAt), asc(tasks.id))
      .all();
    return rows.map(({ task, previousTaskId, nextTaskId, summary, waitingForInput }) => ({
      ...task,
      planningTaskId: task.plannedWork?.planningTaskId ?? null,
      previousTaskId,
      nextTaskId,
      ...(summary !== null && {
        planningDecision: { summary, waitingForInput: Boolean(waitingForInput) },
      }),
    }));
  }
  return {
    register(task) {
      return db.transaction(
        (tx) => {
          const inserted = tx
            .insert(tasks)
            .values(task)
            .onConflictDoNothing({
              target: [tasks.projectId, tasks.requestKey],
            })
            .returning({ id: tasks.id })
            .get();
          const [stored] = readTasks(
            and(eq(tasks.projectId, task.projectId), eq(tasks.requestKey, task.requestKey))!,
          );
          if (!stored) throw new Error("Task registration returned no record");
          return { task: stored, created: !!inserted };
        },
        { behavior: "immediate" },
      );
    },
    listByProject(projectId) {
      return readTasks(eq(tasks.projectId, projectId));
    },
    findById(id) {
      return readTasks(eq(tasks.id, id))[0];
    },
  };
}
