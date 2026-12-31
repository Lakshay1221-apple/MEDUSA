import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { TaskRevisionsService } from '../task-revisions/task-revisions.service';
import { ScoringService } from '../scoring/scoring.service';
import { StreaksService } from '../streaks/streaks.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DOMAIN_EVENTS } from '../common/constants/events';
import { addDaysToDateString } from '../common/utils/timezone';
import { CreateTaskDto } from './dto/create-task.dto';
import { UpdateTaskDto } from './dto/update-task.dto';
import { CompleteTaskDto } from './dto/complete-task.dto';
import { SkipTaskDto } from './dto/skip-task.dto';
import { AbandonTaskDto } from './dto/abandon-task.dto';
import { RescheduleTaskDto } from './dto/reschedule-task.dto';
import {
  TaskStatus,
  ChangeActor,
  TaskOrigin,
  VerificationStatus,
  DependencyType,
} from '@prisma/client';
import { assertValidTaskTransition } from './task-state-machine';

@Injectable()
export class TasksService {
  private readonly logger = new Logger(TasksService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly taskRevisionsService: TaskRevisionsService,
    private readonly scoringService: ScoringService,
    private readonly streaksService: StreaksService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  /**
   * Creates a task and its initial revision.
   */
  async createTask(userId: string, dto: CreateTaskDto) {
    const arc = await this.prisma.arc.findUnique({
      where: { id: dto.arc_id },
    });
    if (!arc || arc.user_id !== userId) {
      throw new ForbiddenException({
        code: 'ARC_ACCESS_DENIED',
        message: 'Arc does not belong to the user or does not exist',
      });
    }

    const task = await this.prisma.$transaction(async (tx) => {
      const created = await tx.task.create({
        data: {
          user_id: userId,
          arc_id: dto.arc_id,
          title: dto.title,
          description: dto.description || null,
          category_id: dto.category_id,
          estimated_minutes: dto.estimated_minutes ?? 30,
          difficulty: dto.difficulty ?? 1,
          priority: dto.priority ?? 'MEDIUM',
          scheduled_date: dto.scheduled_date || null,
          scheduled_start: dto.scheduled_start || null,
          scheduled_end: dto.scheduled_end || null,
          deadline: dto.deadline ? new Date(dto.deadline) : null,
          status: dto.status ?? TaskStatus.BACKLOG,
          origin: dto.origin ?? TaskOrigin.USER,
          verification_type: dto.verification_type ?? 'MANUAL',
          verification_status: VerificationStatus.UNVERIFIED,
          source_document_id: dto.source_document_id || null,
          source_section_id: dto.source_section_id || null,
        },
      });

      // Handle dependencies if provided
      if (dto.depends_on_task_ids && dto.depends_on_task_ids.length > 0) {
        for (const depId of dto.depends_on_task_ids) {
          await tx.taskDependency.create({
            data: {
              task_id: created.id,
              depends_on_task_id: depId,
              type: DependencyType.BLOCKING,
            },
          });
        }
      }

      // Create initial revision v1
      const revisionActor =
        dto.origin === TaskOrigin.AI ? ChangeActor.AI : ChangeActor.USER;
      await this.taskRevisionsService.createRevision(
        {
          taskId: created.id,
          title: created.title,
          description: created.description,
          categoryId: created.category_id,
          estimatedMinutes: created.estimated_minutes,
          difficulty: created.difficulty,
          priority: created.priority,
          changedBy: revisionActor,
          changeSummary: 'Initial creation',
        },
        tx,
      );

      // Create immutable TaskEvent
      await tx.taskEvent.create({
        data: {
          task_id: created.id,
          user_id: userId,
          from_status: null,
          to_status: created.status,
          event_type: 'TASK_CREATED',
          actor: revisionActor,
        },
      });

      return created;
    });

    this.eventEmitter.emit(DOMAIN_EVENTS.TASK_CREATED, {
      userId,
      arcId: task.arc_id,
      taskId: task.id,
    });

    return this.getTaskById(userId, task.id);
  }

  /**
   * Retrieves a task by ID ensuring ownership.
   */
  async getTaskById(userId: string, taskId: string) {
    const task = await this.prisma.task.findUnique({
      where: { id: taskId },
      include: {
        category: true,
        dependencies: { include: { depends_on: true } },
        dependent_tasks: { include: { task: true } },
        revisions: { orderBy: { version: 'desc' } },
        events: { orderBy: { occurred_at: 'desc' } },
      },
    });

    if (!task) {
      throw new NotFoundException({
        code: 'TASK_NOT_FOUND',
        message: `Task ${taskId} not found`,
      });
    }

    if (task.user_id !== userId) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'You do not own this task',
      });
    }

    return task;
  }

  /**
   * Lists tasks for a user, optionally filtered by arc, date, and status.
   */
  async listTasks(
    userId: string,
    filters?: {
      arcId?: string;
      date?: string;
      status?: TaskStatus;
      categoryId?: string;
    },
  ) {
    return this.prisma.task.findMany({
      where: {
        user_id: userId,
        ...(filters?.arcId ? { arc_id: filters.arcId } : {}),
        ...(filters?.date ? { scheduled_date: filters.date } : {}),
        ...(filters?.status ? { status: filters.status } : {}),
        ...(filters?.categoryId ? { category_id: filters.categoryId } : {}),
      },
      include: {
        category: true,
        dependencies: true,
      },
      orderBy: [{ scheduled_start: 'asc' }, { created_at: 'asc' }],
    });
  }

  /**
   * Updates a task. If core definition fields change, records a new revision.
   */
  async updateTask(userId: string, taskId: string, dto: UpdateTaskDto) {
    const task = await this.getTaskById(userId, taskId);

    if (dto.status && dto.status !== task.status) {
      assertValidTaskTransition(task.status, dto.status);
    }

    const definitionChanged =
      (dto.title !== undefined && dto.title !== task.title) ||
      (dto.description !== undefined && dto.description !== task.description) ||
      (dto.category_id !== undefined && dto.category_id !== task.category_id) ||
      (dto.estimated_minutes !== undefined &&
        dto.estimated_minutes !== task.estimated_minutes) ||
      (dto.difficulty !== undefined && dto.difficulty !== task.difficulty) ||
      (dto.priority !== undefined && dto.priority !== task.priority);

    if (definitionChanged) {
      await this.taskRevisionsService.createRevision({
        taskId: task.id,
        title: dto.title ?? task.title,
        description: dto.description ?? task.description,
        categoryId: dto.category_id ?? task.category_id,
        estimatedMinutes: dto.estimated_minutes ?? task.estimated_minutes,
        difficulty: dto.difficulty ?? task.difficulty,
        priority: dto.priority ?? task.priority,
        changedBy: ChangeActor.USER,
        changeSummary: 'User update',
      });
    }

    const updated = await this.prisma.task.update({
      where: { id: taskId },
      data: {
        title: dto.title,
        description: dto.description,
        category_id: dto.category_id,
        estimated_minutes: dto.estimated_minutes,
        actual_minutes: dto.actual_minutes,
        difficulty: dto.difficulty,
        priority: dto.priority,
        scheduled_date: dto.scheduled_date,
        scheduled_start: dto.scheduled_start,
        scheduled_end: dto.scheduled_end,
        deadline: dto.deadline ? new Date(dto.deadline) : undefined,
        status: dto.status,
        verification_type: dto.verification_type,
        user_modified: definitionChanged ? true : undefined,
      },
    });

    await this.prisma.taskEvent.create({
      data: {
        task_id: taskId,
        user_id: userId,
        from_status: task.status,
        to_status: updated.status,
        event_type: 'TASK_UPDATED',
        actor: ChangeActor.USER,
        metadata: JSON.stringify(dto),
      },
    });

    this.eventEmitter.emit(DOMAIN_EVENTS.TASK_UPDATED, {
      userId,
      arcId: task.arc_id,
      taskId,
    });

    return this.getTaskById(userId, taskId);
  }

  /**
   * Completes a task atomically, triggers authoritative scoring and updates ArcDay.
   */
  async completeTask(userId: string, taskId: string, dto?: CompleteTaskDto) {
    const task = await this.getTaskById(userId, taskId);

    if (task.status === TaskStatus.COMPLETED) {
      throw new BadRequestException({
        code: 'TASK_ALREADY_COMPLETED',
        message: 'Task has already been completed.',
      });
    }

    assertValidTaskTransition(task.status, TaskStatus.COMPLETED);

    const actualMinutes = dto?.actual_minutes ?? task.estimated_minutes;
    const points = this.scoringService.calculateTaskCompletionPoints(task);

    const { updatedTask, scoreEvent, pendingEvents } =
      await this.prisma.$transaction(async (tx) => {
        const claimed = await tx.task.updateMany({
          where: {
            id: taskId,
            user_id: userId,
            status: task.status,
          },
          data: {
            status: TaskStatus.COMPLETED,
            actual_minutes: actualMinutes,
          },
        });

        if (claimed.count === 0) {
          throw new BadRequestException({
            code: 'TASK_ALREADY_COMPLETED',
            message: 'Task has already been completed or modified.',
          });
        }

        const refreshed = await tx.task.findUnique({ where: { id: taskId } });

        const taskEvent = await tx.taskEvent.create({
          data: {
            task_id: taskId,
            user_id: userId,
            from_status: task.status,
            to_status: TaskStatus.COMPLETED,
            event_type: 'TASK_COMPLETED',
            actor: ChangeActor.USER,
            metadata: dto ? JSON.stringify(dto) : undefined,
          },
        });

        const scoreRes = await this.scoringService.applyScoreDelta(
          {
            userId,
            arcId: task.arc_id,
            taskEventId: taskEvent.id,
            delta: points,
            reason: `Task completed: ${task.title}`,
          },
          tx,
        );

        await tx.userStats.update({
          where: { arc_id: task.arc_id },
          data: {
            total_completed: { increment: 1 },
          },
        });

        if (task.scheduled_date) {
          await tx.arcDay.upsert({
            where: {
              arc_id_date: {
                arc_id: task.arc_id,
                date: task.scheduled_date,
              },
            },
            create: {
              arc_id: task.arc_id,
              date: task.scheduled_date,
              completed_tasks: 1,
              completed_minutes: actualMinutes,
              score_delta: points,
            },
            update: {
              completed_tasks: { increment: 1 },
              completed_minutes: { increment: actualMinutes },
              score_delta: { increment: points },
            },
          });
        }

        return {
          updatedTask: refreshed || { ...task, status: TaskStatus.COMPLETED, actual_minutes: actualMinutes },
          scoreEvent: scoreRes.scoreEvent,
          pendingEvents: scoreRes.pendingEvents || [],
        };
      });

    for (const evt of pendingEvents) {
      this.eventEmitter.emit(evt.event, evt.payload);
    }

    this.eventEmitter.emit(DOMAIN_EVENTS.TASK_COMPLETED, {
      userId,
      arcId: task.arc_id,
      taskId: task.id,
      points,
    });

    return {
      task: updatedTask,
      scoreDelta: points,
      scoreEventId: scoreEvent.id,
    };
  }

  /**
   * Skips a task atomically with exact commitment phrase validation, applies penalty,
   * breaks current streak, and schedules next occurrence for next day.
   */
  async skipTask(userId: string, taskId: string, dto: SkipTaskDto) {
    const task = await this.getTaskById(userId, taskId);

    if (
      task.status === TaskStatus.COMPLETED ||
      task.status === TaskStatus.SKIPPED ||
      task.status === TaskStatus.ABANDONED
    ) {
      throw new BadRequestException({
        code: 'TASK_ALREADY_RESOLVED',
        message: `Task is already in status ${task.status} and cannot be skipped.`,
      });
    }

    assertValidTaskTransition(task.status, TaskStatus.SKIPPED);

    if (dto.reason_code === 'OTHER' && (!dto.reason_text || !dto.reason_text.trim())) {
      throw new BadRequestException({
        code: 'MISSING_SKIP_REASON_TEXT',
        message: "Reason text is required when reason_code is 'OTHER'",
      });
    }

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
    });

    const expectedPhrase = (user?.commitment_phrase || 'I ACCEPT THE COST')
      .trim()
      .toLowerCase();
    const providedPhrase = (dto.commitment_phrase || '').trim().toLowerCase();

    if (providedPhrase !== expectedPhrase) {
      throw new BadRequestException({
        code: 'INVALID_COMMITMENT_PHRASE',
        message: 'Commitment phrase does not match the required phrase.',
      });
    }

    const penalty = this.scoringService.getSkipPenalty();
    const nextDate = task.scheduled_date
      ? addDaysToDateString(task.scheduled_date, 1)
      : null;

    const { updatedTask, scoreEvent, nextOccurrence, pendingEvents } =
      await this.prisma.$transaction(async (tx) => {
        const claimed = await tx.task.updateMany({
          where: {
            id: taskId,
            user_id: userId,
            status: task.status,
          },
          data: {
            status: TaskStatus.SKIPPED,
          },
        });

        if (claimed.count === 0) {
          throw new BadRequestException({
            code: 'TASK_ALREADY_RESOLVED',
            message: 'Task has already been resolved or modified.',
          });
        }

        const refreshed = await tx.task.findUnique({ where: { id: taskId } });

        const taskEvent = await tx.taskEvent.create({
          data: {
            task_id: taskId,
            user_id: userId,
            from_status: task.status,
            to_status: TaskStatus.SKIPPED,
            event_type: 'TASK_SKIPPED',
            reason_code: dto.reason_code,
            reason_text: dto.reason_text || null,
            actor: ChangeActor.USER,
          },
        });

        const scoreRes = await this.scoringService.applyScoreDelta(
          {
            userId,
            arcId: task.arc_id,
            taskEventId: taskEvent.id,
            delta: penalty,
            reason: `Task skipped: ${task.title} (${dto.reason_code})`,
          },
          tx,
        );

        const streakRes = await this.streaksService.breakStreak(
          userId,
          task.arc_id,
          `Task skipped: ${task.title}`,
          tx,
        );

        await tx.userStats.update({
          where: { arc_id: task.arc_id },
          data: {
            total_skipped: { increment: 1 },
          },
        });

        let createdNext = null;
        if (nextDate) {
          createdNext = await tx.task.create({
            data: {
              user_id: userId,
              arc_id: task.arc_id,
              title: task.title,
              description: task.description,
              category_id: task.category_id,
              estimated_minutes: task.estimated_minutes,
              difficulty: task.difficulty,
              priority: task.priority,
              scheduled_date: nextDate,
              scheduled_start: task.scheduled_start,
              scheduled_end: task.scheduled_end,
              deadline: task.deadline,
              status: TaskStatus.PENDING,
              origin: task.origin,
              user_modified: task.user_modified,
              verification_type: task.verification_type,
              verification_status: VerificationStatus.UNVERIFIED,
              source_document_id: task.source_document_id,
              source_section_id: task.source_section_id,
              rescheduled_from_task_id: task.id,
            },
          });

          await this.taskRevisionsService.createRevision(
            {
              taskId: createdNext.id,
              title: createdNext.title,
              description: createdNext.description,
              categoryId: createdNext.category_id,
              estimatedMinutes: createdNext.estimated_minutes,
              difficulty: createdNext.difficulty,
              priority: createdNext.priority,
              changedBy: ChangeActor.SYSTEM,
              changeSummary: `Automatically rescheduled from skipped task ${task.id}`,
            },
            tx,
          );
        }

        if (task.scheduled_date) {
          await tx.arcDay.upsert({
            where: {
              arc_id_date: {
                arc_id: task.arc_id,
                date: task.scheduled_date,
              },
            },
            create: {
              arc_id: task.arc_id,
              date: task.scheduled_date,
              skipped_tasks: 1,
              score_delta: penalty,
            },
            update: {
              skipped_tasks: { increment: 1 },
              score_delta: { increment: penalty },
            },
          });
        }

        return {
          updatedTask: refreshed || { ...task, status: TaskStatus.SKIPPED },
          scoreEvent: scoreRes.scoreEvent,
          nextOccurrence: createdNext,
          pendingEvents: [
            ...(scoreRes.pendingEvents || []),
            ...(streakRes?.pendingEvents || []),
          ],
        };
      });

    for (const evt of pendingEvents) {
      this.eventEmitter.emit(evt.event, evt.payload);
    }

    this.eventEmitter.emit(DOMAIN_EVENTS.TASK_SKIPPED, {
      userId,
      arcId: task.arc_id,
      taskId: task.id,
      penalty,
      nextOccurrenceId: nextOccurrence?.id,
    });

    return {
      task: updatedTask,
      penalty,
      scoreEventId: scoreEvent.id,
      nextOccurrence,
    };
  }

  /**
   * Permanently abandons a task atomically with penalty, streak reset, and ArcDay update.
   */
  async abandonTask(userId: string, taskId: string, dto: AbandonTaskDto) {
    const task = await this.getTaskById(userId, taskId);

    if (
      task.status === TaskStatus.COMPLETED ||
      task.status === TaskStatus.ABANDONED
    ) {
      throw new BadRequestException({
        code: 'TASK_ALREADY_RESOLVED',
        message: `Task is already ${task.status} and cannot be abandoned.`,
      });
    }

    assertValidTaskTransition(task.status, TaskStatus.ABANDONED);

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
    });

    const expectedPhrase = (user?.commitment_phrase || 'I ACCEPT THE COST')
      .trim()
      .toLowerCase();
    const providedPhrase = (dto.commitment_phrase || '').trim().toLowerCase();

    if (providedPhrase !== expectedPhrase) {
      throw new BadRequestException({
        code: 'INVALID_COMMITMENT_PHRASE',
        message: 'Commitment phrase does not match the required phrase.',
      });
    }

    const penalty = this.scoringService.getAbandonPenalty();

    const { updatedTask, scoreEvent, pendingEvents } =
      await this.prisma.$transaction(async (tx) => {
        const claimed = await tx.task.updateMany({
          where: {
            id: taskId,
            user_id: userId,
            status: task.status,
          },
          data: {
            status: TaskStatus.ABANDONED,
          },
        });

        if (claimed.count === 0) {
          throw new BadRequestException({
            code: 'TASK_ALREADY_RESOLVED',
            message: 'Task has already been resolved or modified.',
          });
        }

        const refreshed = await tx.task.findUnique({ where: { id: taskId } });

        const taskEvent = await tx.taskEvent.create({
          data: {
            task_id: taskId,
            user_id: userId,
            from_status: task.status,
            to_status: TaskStatus.ABANDONED,
            event_type: 'TASK_ABANDONED',
            reason_text: dto.reason,
            actor: ChangeActor.USER,
          },
        });

        const scoreRes = await this.scoringService.applyScoreDelta(
          {
            userId,
            arcId: task.arc_id,
            taskEventId: taskEvent.id,
            delta: penalty,
            reason: `Task abandoned: ${task.title} (${dto.reason})`,
          },
          tx,
        );

        const streakRes = await this.streaksService.breakStreak(
          userId,
          task.arc_id,
          `Task abandoned: ${task.title}`,
          tx,
        );

        await tx.userStats.update({
          where: { arc_id: task.arc_id },
          data: {
            total_abandoned: { increment: 1 },
          },
        });

        if (task.scheduled_date) {
          await tx.arcDay.upsert({
            where: {
              arc_id_date: {
                arc_id: task.arc_id,
                date: task.scheduled_date,
              },
            },
            create: {
              arc_id: task.arc_id,
              date: task.scheduled_date,
              abandoned_tasks: 1,
              score_delta: penalty,
            },
            update: {
              abandoned_tasks: { increment: 1 },
              score_delta: { increment: penalty },
            },
          });
        }

        return {
          updatedTask: refreshed || { ...task, status: TaskStatus.ABANDONED },
          scoreEvent: scoreRes.scoreEvent,
          pendingEvents: [
            ...(scoreRes.pendingEvents || []),
            ...(streakRes?.pendingEvents || []),
          ],
        };
      });

    for (const evt of pendingEvents) {
      this.eventEmitter.emit(evt.event, evt.payload);
    }

    this.eventEmitter.emit(DOMAIN_EVENTS.TASK_ABANDONED, {
      userId,
      arcId: task.arc_id,
      taskId: task.id,
      penalty,
    });

    return {
      task: updatedTask,
      penalty,
      scoreEventId: scoreEvent.id,
    };
  }

  /**
   * Reschedules a task to a new date atomically, preserving historical occurrence.
   */
  async rescheduleTask(userId: string, taskId: string, dto: RescheduleTaskDto) {
    const task = await this.getTaskById(userId, taskId);

    if (
      task.status === TaskStatus.COMPLETED ||
      task.status === TaskStatus.ABANDONED
    ) {
      throw new BadRequestException({
        code: 'TASK_ALREADY_RESOLVED',
        message: `Task is already ${task.status} and cannot be rescheduled.`,
      });
    }

    assertValidTaskTransition(task.status, TaskStatus.RESCHEDULED);

    const newOccurrence = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.task.updateMany({
        where: {
          id: taskId,
          user_id: userId,
          status: task.status,
        },
        data: {
          status: TaskStatus.RESCHEDULED,
        },
      });

      if (claimed.count === 0) {
        throw new BadRequestException({
          code: 'TASK_ALREADY_RESOLVED',
          message: 'Task has already been modified.',
        });
      }

      await tx.taskEvent.create({
        data: {
          task_id: taskId,
          user_id: userId,
          from_status: task.status,
          to_status: TaskStatus.RESCHEDULED,
          event_type: 'TASK_RESCHEDULED',
          reason_text: dto.reason || null,
          actor: ChangeActor.USER,
        },
      });

      const created = await tx.task.create({
        data: {
          user_id: userId,
          arc_id: task.arc_id,
          title: task.title,
          description: task.description,
          category_id: task.category_id,
          estimated_minutes: task.estimated_minutes,
          difficulty: task.difficulty,
          priority: task.priority,
          scheduled_date: dto.scheduled_date,
          scheduled_start: dto.scheduled_start || task.scheduled_start,
          scheduled_end: dto.scheduled_end || task.scheduled_end,
          deadline: task.deadline,
          status: TaskStatus.PENDING,
          origin: task.origin,
          user_modified: task.user_modified,
          verification_type: task.verification_type,
          verification_status: VerificationStatus.UNVERIFIED,
          source_document_id: task.source_document_id,
          source_section_id: task.source_section_id,
          rescheduled_from_task_id: task.id,
        },
      });

      await this.taskRevisionsService.createRevision(
        {
          taskId: created.id,
          title: created.title,
          description: created.description,
          categoryId: created.category_id,
          estimatedMinutes: created.estimated_minutes,
          difficulty: created.difficulty,
          priority: created.priority,
          changedBy: ChangeActor.USER,
          changeSummary: `Rescheduled from task ${task.id} to ${dto.scheduled_date}`,
        },
        tx,
      );

      return created;
    });

    this.eventEmitter.emit(DOMAIN_EVENTS.TASK_RESCHEDULED, {
      userId,
      arcId: task.arc_id,
      oldTaskId: task.id,
      newTaskId: newOccurrence.id,
      targetDate: dto.scheduled_date,
    });

    return {
      originalTask: task,
      rescheduledTask: newOccurrence,
    };
  }

  /**
   * Deletes a task ONLY if it is still in BACKLOG status.
   */
  async deleteTask(userId: string, taskId: string) {
    const task = await this.getTaskById(userId, taskId);

    if (task.status !== TaskStatus.BACKLOG) {
      throw new BadRequestException({
        code: 'CANNOT_DELETE_ACTIVE_TASK',
        message: 'Only tasks in BACKLOG status can be deleted. Use abandon or skip for scheduled tasks.',
      });
    }

    await this.prisma.task.delete({
      where: { id: taskId },
    });

    return { success: true, message: `Task ${taskId} deleted successfully.` };
  }
}
