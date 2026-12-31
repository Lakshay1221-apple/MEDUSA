import { Injectable, NotFoundException, ForbiddenException } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { ChangeActor, Prisma, TaskPriority } from '@prisma/client';

export interface CreateRevisionParams {
  taskId: string;
  title: string;
  description?: string | null;
  categoryId: string;
  estimatedMinutes: number;
  difficulty: number;
  priority: TaskPriority;
  changedBy: ChangeActor;
  changeSummary?: string;
}

@Injectable()
export class TaskRevisionsService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Creates a new versioned revision for a task.
   */
  async createRevision(
    params: CreateRevisionParams,
    tx?: Prisma.TransactionClient,
  ) {
    const db = tx ?? this.prisma;
    const {
      taskId,
      title,
      description,
      categoryId,
      estimatedMinutes,
      difficulty,
      priority,
      changedBy,
      changeSummary,
    } = params;

    // Get latest version number
    const latestRevision = await db.taskRevision.findFirst({
      where: { task_id: taskId },
      orderBy: { version: 'desc' },
    });

    const nextVersion = latestRevision ? latestRevision.version + 1 : 1;

    const revision = await db.taskRevision.create({
      data: {
        task_id: taskId,
        version: nextVersion,
        title,
        description: description || null,
        category_id: categoryId,
        estimated_minutes: estimatedMinutes,
        difficulty,
        priority,
        changed_by: changedBy,
        change_summary: changeSummary || null,
      },
    });

    // Only mark user_modified on intentional edits (v2+), not initial creation
    await db.task.update({
      where: { id: taskId },
      data: {
        current_revision_id: revision.id,
        user_modified:
          changedBy === ChangeActor.USER && nextVersion > 1 ? true : undefined,
      },
    });

    return revision;
  }

  /**
   * Returns complete history of revisions for a task, enforcing ownership.
   */
  async getRevisionHistory(userId: string, taskId: string) {
    const task = await this.prisma.task.findUnique({
      where: { id: taskId },
      select: { id: true, user_id: true },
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

    return this.prisma.taskRevision.findMany({
      where: { task_id: taskId },
      orderBy: { version: 'desc' },
      include: { category: true },
    });
  }
}
