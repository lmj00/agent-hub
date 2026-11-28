import { sql } from "drizzle-orm";
import { runs, tasks } from "../../db/schema.js";

// A stopped status alone does not prove that the execution released its resources.
export const unresolvedRun = sql`${runs.status} = 'running' OR (${runs.status} IN ('interrupted', 'blocked', 'waiting_capacity') AND ${runs.terminationConfirmedAt} IS NULL)`;

// SQLite can find the occupied execution slot through runs_one_active. Resolve its
// project once per listing instead of walking the run history of every project.
export const projectsAwaitingTermination = sql`select ${tasks.projectId} from ${runs}
  join ${tasks} on ${tasks.id} = ${runs.taskId}
  where (${unresolvedRun}) and ${runs.status} <> 'running'`;
