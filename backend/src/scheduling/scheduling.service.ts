import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { GenerateScheduleDto } from './dto/generate-schedule.dto';
import {
  AutoSchedulerEngine,
  SchedulerArcInput,
  SchedulerTaskInput,
} from './auto-scheduler.engine';
import { SchedulePlanStatus, TaskStatus, HabitFrequency } from '@prisma/client';
import { getDateRangeArray, getDayOfWeek } from '../common/utils/timezone';

@Injectable()
export class SchedulingService {
  private readonly logger = new Logger(SchedulingService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Generates a new SchedulePlan draft for the Arc.
   */
  async generateSchedulePlan(userId: string, dto: GenerateScheduleDto) {
    const arc = await this.prisma.arc.findUnique({
      where: { id: dto.arc_id },
      include: {
        habits: { where: { active: true } },
      },
    });

    if (!arc || arc.user_id !== userId) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'Access to this arc is forbidden',
      });
    }

    const tasks = await this.prisma.task.findMany({
      where: {
        arc_id: dto.arc_id,
        status: { in: [TaskStatus.BACKLOG, TaskStatus.PENDING] },
      },
      include: {
        dependencies: true,
      },
    });

    const startDateStr = arc.start_date.toISOString().split('T')[0];
    const endDateStr = arc.end_date.toISOString().split('T')[0];

    const arcInput: SchedulerArcInput = {
      id: arc.id,
      startDate: startDateStr,
      endDate: endDateStr,
      dailyCapacityMinutes: arc.daily_capacity_minutes,
      weeklyCapacityMinutes: arc.weekly_capacity_minutes,
      blackoutDates: dto.blackout_dates || [],
    };

    const taskInputs: SchedulerTaskInput[] = tasks.map((t) => ({
      id: t.id,
      title: t.title,
      estimatedMinutes: t.estimated_minutes,
      difficulty: t.difficulty,
      priority: t.priority as any,
      categoryId: t.category_id,
      deadline: t.deadline ? t.deadline.toISOString() : null,
      scheduledDate: t.scheduled_date,
      isPinned: dto.pinned_task_ids?.includes(t.id) || t.user_modified,
      dependsOnTaskIds: t.dependencies.map((d) => d.depends_on_task_id),
    }));

    // Reserve daily habit minutes without double-counting already-generated habit tasks
    const existingCommitments: Record<string, number> = {};
    const arcDates = getDateRangeArray(startDateStr, endDateStr);
    const activeHabits = arc.habits || [];

    for (const d of arcDates) {
      const dow = getDayOfWeek(d);
      const isWeekend = dow === 'SAT' || dow === 'SUN';
      let reserved = 0;

      for (const h of activeHabits) {
        const eligible =
          h.frequency === HabitFrequency.DAILY ||
          (h.frequency === HabitFrequency.WEEKDAYS && !isWeekend) ||
          (h.frequency === HabitFrequency.WEEKENDS && isWeekend) ||
          (h.frequency === HabitFrequency.CUSTOM && h.target_days.includes(dow));

        if (!eligible) continue;

        const alreadyExists = tasks.some(
          (t) =>
            t.scheduled_date === d &&
            t.title === h.title &&
            t.category_id === h.category_id,
        );
        if (!alreadyExists) {
          reserved += h.estimated_minutes;
        }
      }

      if (reserved > 0) {
        existingCommitments[d] = reserved;
      }
    }

    const { placements, unscheduled } = AutoSchedulerEngine.scheduleWithDiagnostics(
      arcInput,
      taskInputs,
      existingCommitments,
    );

    // Save as DRAFT SchedulePlan
    const plan = await this.prisma.schedulePlan.create({
      data: {
        arc_id: arc.id,
        status: SchedulePlanStatus.DRAFT,
        algorithm_version: '1.1.0',
        items: {
          create: placements.map((p) => ({
            task_id: p.taskId,
            date: p.date,
            start_time: p.startTime || null,
            end_time: p.endTime || null,
            reason: p.reason,
          })),
        },
      },
      include: {
        items: { include: { task: true } },
      },
    });

    return Object.assign(plan, { unscheduled });
  }

  /**
   * Accepts a schedule plan, applying its dates to the actual tasks.
   */
  async acceptSchedulePlan(userId: string, planId: string) {
    const plan = await this.prisma.schedulePlan.findUnique({
      where: { id: planId },
      include: {
        arc: true,
        items: true,
      },
    });

    if (!plan || plan.arc.user_id !== userId) {
      throw new NotFoundException({
        code: 'SCHEDULE_PLAN_NOT_FOUND',
        message: 'Schedule plan not found',
      });
    }

    if (plan.status === SchedulePlanStatus.ACCEPTED) {
      return plan;
    }

    return this.prisma.$transaction(async (tx) => {
      // Atomic claim to prevent concurrent double-acceptance
      const claimed = await tx.schedulePlan.updateMany({
        where: { id: planId, status: SchedulePlanStatus.DRAFT },
        data: { status: SchedulePlanStatus.ACCEPTED },
      });

      if (claimed.count === 0) {
        return tx.schedulePlan.findUnique({
          where: { id: planId },
          include: { items: { include: { task: true } } },
        });
      }

      // Mark prior accepted plans as SUPERSEDED
      await tx.schedulePlan.updateMany({
        where: {
          arc_id: plan.arc_id,
          id: { not: planId },
          status: SchedulePlanStatus.ACCEPTED,
        },
        data: { status: SchedulePlanStatus.SUPERSEDED },
      });

      // Apply scheduled dates to tasks and keep ArcDay planned counters accurate
      for (const item of plan.items) {
        const existingTask = await tx.task.findUnique({
          where: { id: item.task_id },
        });
        if (!existingTask) continue;

        const wasPlannedOnOldDate =
          existingTask.scheduled_date && existingTask.status !== TaskStatus.BACKLOG;

        if (wasPlannedOnOldDate && existingTask.scheduled_date !== item.date) {
          await tx.arcDay.updateMany({
            where: {
              arc_id: plan.arc_id,
              date: existingTask.scheduled_date!,
              planned_tasks: { gt: 0 },
            },
            data: {
              planned_tasks: { decrement: 1 },
              planned_minutes: { decrement: existingTask.estimated_minutes },
            },
          });
        }

        await tx.task.update({
          where: { id: item.task_id },
          data: {
            scheduled_date: item.date,
            scheduled_start: item.start_time,
            scheduled_end: item.end_time,
            status: TaskStatus.PENDING,
          },
        });

        if (!wasPlannedOnOldDate || existingTask.scheduled_date !== item.date) {
          await tx.arcDay.upsert({
            where: {
              arc_id_date: {
                arc_id: plan.arc_id,
                date: item.date,
              },
            },
            create: {
              arc_id: plan.arc_id,
              date: item.date,
              planned_tasks: 1,
              planned_minutes: existingTask.estimated_minutes,
            },
            update: {
              planned_tasks: { increment: 1 },
              planned_minutes: { increment: existingTask.estimated_minutes },
            },
          });
        }
      }

      return tx.schedulePlan.findUnique({
        where: { id: planId },
        include: {
          items: { include: { task: true } },
        },
      });
    });
  }

  async getLatestPlan(userId: string, arcId: string) {
    const arc = await this.prisma.arc.findUnique({
      where: { id: arcId },
    });
    if (!arc || arc.user_id !== userId) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'Access to this arc is forbidden',
      });
    }

    return this.prisma.schedulePlan.findFirst({
      where: { arc_id: arcId },
      orderBy: { generated_at: 'desc' },
      include: {
        items: { include: { task: true } },
      },
    });
  }
}
