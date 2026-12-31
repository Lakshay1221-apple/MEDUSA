import { getDateRangeArray } from '../common/utils/timezone';

export interface SchedulerTaskInput {
  id: string;
  title: string;
  estimatedMinutes: number;
  difficulty: number;
  priority: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
  categoryId: string;
  deadline?: string | null;
  scheduledDate?: string | null;
  isPinned?: boolean;
  dependsOnTaskIds: string[];
}

export interface SchedulerArcInput {
  id: string;
  startDate: string; // YYYY-MM-DD
  endDate: string; // YYYY-MM-DD
  dailyCapacityMinutes: number;
  weeklyCapacityMinutes: number;
  blackoutDates: string[];
}

export interface ScheduledPlacement {
  taskId: string;
  date: string;
  startTime?: string;
  endTime?: string;
  reason: string;
}

export interface UnscheduledTaskInfo {
  taskId: string;
  reason: string;
}

export interface ScheduleResult {
  placements: ScheduledPlacement[];
  unscheduled: UnscheduledTaskInfo[];
}

export class AutoSchedulerEngine {
  /**
   * Generates a schedule plan mapping tasks to available dates within daily/weekly capacity and deadlines.
   */
  static schedule(
    arc: SchedulerArcInput,
    tasks: SchedulerTaskInput[],
    existingDailyCommitments: Record<string, number> = {},
  ): ScheduledPlacement[] {
    return this.scheduleWithDiagnostics(arc, tasks, existingDailyCommitments).placements;
  }

  /**
   * Generates a schedule plan with explicit diagnostics for any unscheduled tasks.
   */
  static scheduleWithDiagnostics(
    arc: SchedulerArcInput,
    tasks: SchedulerTaskInput[],
    existingDailyCommitments: Record<string, number> = {},
  ): ScheduleResult {
    const dates = getDateRangeArray(arc.startDate, arc.endDate);
    const availableDates = dates.filter((d) => !arc.blackoutDates.includes(d));

    if (availableDates.length === 0) {
      return {
        placements: [],
        unscheduled: tasks.map((t) => ({
          taskId: t.id,
          reason: 'No available dates in Arc range',
        })),
      };
    }

    const dailyRemainingCapacity: Record<string, number> = {};
    const weeklyRemainingCapacity: Record<string, number> = {};

    for (const d of dates) {
      const weekKey = this.getWeekKey(d);
      if (weeklyRemainingCapacity[weekKey] === undefined) {
        weeklyRemainingCapacity[weekKey] = arc.weeklyCapacityMinutes;
      }
      const alreadyCommitted = existingDailyCommitments[d] || 0;
      weeklyRemainingCapacity[weekKey] = Math.max(
        0,
        weeklyRemainingCapacity[weekKey] - alreadyCommitted,
      );
      if (availableDates.includes(d)) {
        dailyRemainingCapacity[d] = Math.max(0, arc.dailyCapacityMinutes - alreadyCommitted);
      }
    }

    const placements: ScheduledPlacement[] = [];
    const unscheduled: UnscheduledTaskInfo[] = [];
    const scheduledTaskDates = new Map<string, string>();

    const pinnedTasks = tasks.filter((t) => t.isPinned && t.scheduledDate);
    const unplacedTasks = tasks.filter((t) => !(t.isPinned && t.scheduledDate));

    // Place pinned tasks first (respecting their explicit dates)
    for (const pt of pinnedTasks) {
      const targetDate = pt.scheduledDate!;
      const weekKey = this.getWeekKey(targetDate);
      if (dailyRemainingCapacity[targetDate] !== undefined) {
        dailyRemainingCapacity[targetDate] = Math.max(
          0,
          dailyRemainingCapacity[targetDate] - pt.estimatedMinutes,
        );
      }
      if (weeklyRemainingCapacity[weekKey] !== undefined) {
        weeklyRemainingCapacity[weekKey] = Math.max(
          0,
          weeklyRemainingCapacity[weekKey] - pt.estimatedMinutes,
        );
      }
      scheduledTaskDates.set(pt.id, targetDate);
      placements.push({
        taskId: pt.id,
        date: targetDate,
        reason: 'User pinned override',
      });
    }

    // Priority-aware topological sort (dependencies always precede dependents)
    const sortedTasks = this.topologicalSort(unplacedTasks);

    for (const task of sortedTasks) {
      // Check if any in-scope dependency was unscheduled
      const unplacedDep = task.dependsOnTaskIds.find(
        (depId) => unplacedTasks.some((u) => u.id === depId) && !scheduledTaskDates.has(depId),
      );
      if (unplacedDep) {
        unscheduled.push({
          taskId: task.id,
          reason: `Blocked by unscheduled dependency ${unplacedDep}`,
        });
        continue;
      }

      let minDate = availableDates[0];
      for (const depId of task.dependsOnTaskIds) {
        const depDate = scheduledTaskDates.get(depId);
        if (depDate && depDate > minDate) {
          minDate = depDate;
        }
      }

      const deadlineDate = task.deadline ? task.deadline.split('T')[0] : null;
      let placed = false;

      for (const date of availableDates) {
        if (date < minDate) continue;
        if (deadlineDate && date > deadlineDate) break;

        const weekKey = this.getWeekKey(date);
        const dailyRem = dailyRemainingCapacity[date] ?? 0;
        const weeklyRem = weeklyRemainingCapacity[weekKey] ?? 0;

        if (dailyRem >= task.estimatedMinutes && weeklyRem >= task.estimatedMinutes) {
          dailyRemainingCapacity[date] -= task.estimatedMinutes;
          weeklyRemainingCapacity[weekKey] -= task.estimatedMinutes;
          scheduledTaskDates.set(task.id, date);
          placements.push({
            taskId: task.id,
            date,
            reason: `Placed via capacity allocation (daily remaining ${dailyRemainingCapacity[date]}m, weekly remaining ${weeklyRemainingCapacity[weekKey]}m)`,
          });
          placed = true;
          break;
        }
      }

      if (!placed) {
        unscheduled.push({
          taskId: task.id,
          reason: deadlineDate
            ? `Insufficient daily/weekly capacity before deadline ${deadlineDate}`
            : 'Insufficient daily/weekly capacity within Arc dates',
        });
      }
    }

    return { placements, unscheduled };
  }

  private static getWeekKey(dateStr: string): string {
    const date = new Date(dateStr + 'T00:00:00Z');
    const day = date.getUTCDay(); // 0=SUN..6=SAT
    const diffToMonday = day === 0 ? -6 : 1 - day;
    date.setUTCDate(date.getUTCDate() + diffToMonday);
    return date.toISOString().split('T')[0];
  }

  private static topologicalSort(tasks: SchedulerTaskInput[]): SchedulerTaskInput[] {
    const taskMap = new Map<string, SchedulerTaskInput>();
    const inDegree = new Map<string, number>();
    const dependents = new Map<string, string[]>();

    for (const t of tasks) {
      taskMap.set(t.id, t);
      inDegree.set(t.id, 0);
      dependents.set(t.id, []);
    }

    for (const t of tasks) {
      for (const depId of t.dependsOnTaskIds) {
        if (taskMap.has(depId)) {
          inDegree.set(t.id, (inDegree.get(t.id) || 0) + 1);
          dependents.get(depId)!.push(t.id);
        }
      }
    }

    const priorityWeights: Record<string, number> = {
      CRITICAL: 4,
      HIGH: 3,
      MEDIUM: 2,
      LOW: 1,
    };

    const compareTasks = (a: SchedulerTaskInput, b: SchedulerTaskInput) => {
      if (a.deadline && !b.deadline) return -1;
      if (!a.deadline && b.deadline) return 1;
      if (a.deadline && b.deadline && a.deadline !== b.deadline) {
        return a.deadline.localeCompare(b.deadline);
      }
      return (priorityWeights[b.priority] || 2) - (priorityWeights[a.priority] || 2);
    };

    const queue: SchedulerTaskInput[] = [];
    for (const t of tasks) {
      if (inDegree.get(t.id) === 0) {
        queue.push(t);
      }
    }
    queue.sort(compareTasks);

    const result: SchedulerTaskInput[] = [];
    while (queue.length > 0) {
      const current = queue.shift()!;
      result.push(current);

      for (const depTaskId of dependents.get(current.id) || []) {
        const nextDeg = (inDegree.get(depTaskId) || 1) - 1;
        inDegree.set(depTaskId, nextDeg);
        if (nextDeg === 0) {
          queue.push(taskMap.get(depTaskId)!);
          queue.sort(compareTasks);
        }
      }
    }

    // Fallback for any cyclic tasks not yet emitted
    if (result.length < tasks.length) {
      const seen = new Set(result.map((r) => r.id));
      for (const t of tasks) {
        if (!seen.has(t.id)) result.push(t);
      }
    }

    return result;
  }
}
