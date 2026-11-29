// Projects: a plan whose tasks wait on each other.
//
// Pure helpers only — no React Native imports — so the backend's tests can
// import this file directly. Storage lives in api.ts (`@pa/projects`), the
// ordering and dates are worked out on the server (backend projects.ts), and
// this is the phone's side of it: reading a task's priority, saying what it
// waits for, and shaping the changes for the approval card.

export type TaskPriority = 'Low' | 'Medium' | 'High';

export interface Project {
  id: string;
  title: string;
  /** YYYY-MM-DD or an ISO instant, as the user gave it. */
  deadline?: string;
  createdAt: string;
}

/** The fields of a task this file reads; `Task` in api.ts satisfies it. */
export interface ProjectTaskLike {
  id: string;
  title: string;
  isDone?: boolean;
  notes?: string | null;
  priority?: TaskPriority | null;
  projectId?: string | null;
  dependsOn?: string[] | null;
  durationMinutes?: number | null;
}

// Priority used to live only as a "[High] " prefix in the note, and every task
// saved before the field existed still has it. Same pattern as parsePriority in
// tasks.ts (which this file cannot import: it pulls in React Native).
const PRIORITY_PREFIX = /^\[(Low|Medium|High)\]/;

/**
 * A task's priority: its own field when it has one, else the old note prefix,
 * else none. The field wins, so a task edited since the field arrived reads
 * from it even if a stale prefix is still in its note.
 */
export function taskPriority(task: { priority?: TaskPriority | null; notes?: string | null }): TaskPriority | null {
  if (task.priority === 'Low' || task.priority === 'Medium' || task.priority === 'High') return task.priority;
  const m = (task.notes ?? '').match(PRIORITY_PREFIX);
  return m ? (m[1] as TaskPriority) : null;
}

/** The open tasks this one still waits for, in the order it lists them. */
export function waitingFor<T extends ProjectTaskLike>(task: ProjectTaskLike, all: T[]): T[] {
  const byId = new Map(all.map((t) => [t.id, t]));
  return (task.dependsOn ?? [])
    .map((id) => byId.get(id))
    .filter((t): t is T => !!t && !t.isDone);
}

/** The project a task belongs to, if any. */
export function projectOf(task: ProjectTaskLike, projects: Project[]): Project | undefined {
  return task.projectId ? projects.find((p) => p.id === task.projectId) : undefined;
}

/** What a task belongs to and waits for, in one place: for the edit form. */
export function projectContext(
  task: ProjectTaskLike,
  tasks: ProjectTaskLike[],
  projects: Project[],
): { project: string | null; waitsFor: string[] } {
  return {
    project: projectOf(task, projects)?.title ?? null,
    waitsFor: waitingFor(task, tasks).map((t) => t.title),
  };
}
