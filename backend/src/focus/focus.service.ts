import {
  Injectable,
  NotFoundException,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { ScoringService } from '../scoring/scoring.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DOMAIN_EVENTS } from '../common/constants/events';
import { getLocalDateString } from '../common/utils/timezone';
import { StartFocusDto, CompleteFocusDto } from './dto/start-focus.dto';
import { FocusStatus } from '@prisma/client';

@Injectable()
export class FocusService {
  private readonly logger = new Logger(FocusService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly scoringService: ScoringService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  async startFocusSession(userId: string, dto: StartFocusDto) {
    if (dto.task_id) {
      const task = await this.prisma.task.findUnique({
        where: { id: dto.task_id },
      });
      if (!task || task.user_id !== userId) {
        throw new NotFoundException({
          code: 'TASK_NOT_FOUND',
          message: 'Task not found',
        });
      }
    }

    const session = await this.prisma.focusSession.create({
      data: {
        user_id: userId,
        task_id: dto.task_id || null,
        status: FocusStatus.ACTIVE,
        started_at: new Date(),
      },
      include: { task: true },
    });

    this.eventEmitter.emit(DOMAIN_EVENTS.FOCUS_STARTED, {
      userId,
      sessionId: session.id,
      taskId: session.task_id,
    });

    return session;
  }

  async completeFocusSession(
    userId: string,
    sessionId: string,
    _dto?: CompleteFocusDto,
  ) {
    const endedAt = new Date();

    const { updated, durationMinutes, pendingEvents } =
      await this.prisma.$transaction(async (tx) => {
        const session = await tx.focusSession.findUnique({
          where: { id: sessionId },
          include: { task: true },
        });

        if (!session || session.user_id !== userId) {
          throw new NotFoundException({
            code: 'FOCUS_SESSION_NOT_FOUND',
            message: 'Focus session not found',
          });
        }

        if (session.status !== FocusStatus.ACTIVE) {
          throw new BadRequestException({
            code: 'FOCUS_SESSION_ALREADY_RESOLVED',
            message: `Focus session is already in status ${session.status}`,
          });
        }

        // Server-authoritative elapsed duration (never trust client duration_seconds)
        const durationSeconds = Math.max(
          0,
          Math.floor((endedAt.getTime() - session.started_at.getTime()) / 1000),
        );
        const mins = Math.floor(durationSeconds / 60);

        const claimed = await tx.focusSession.updateMany({
          where: {
            id: sessionId,
            user_id: userId,
            status: FocusStatus.ACTIVE,
          },
          data: {
            status: FocusStatus.COMPLETED,
            ended_at: endedAt,
            duration_seconds: durationSeconds,
          },
        });

        if (claimed.count === 0) {
          throw new BadRequestException({
            code: 'FOCUS_SESSION_ALREADY_RESOLVED',
            message: 'Focus session has already been resolved.',
          });
        }

        const completedSession = await tx.focusSession.update({
          where: { id: sessionId },
          data: {},
          include: { task: true },
        });

        // Resolve target Arc (task-linked or user's active arc for standalone sessions)
        let targetArcId = session.task?.arc_id || null;
        let targetTimezone = 'UTC';

        if (targetArcId) {
          const arc = await tx.arc.findUnique({
            where: { id: targetArcId },
            select: { id: true, timezone: true },
          });
          if (arc) targetTimezone = arc.timezone;
        } else {
          const activeArc = await tx.arc.findFirst({
            where: { user_id: userId, status: 'ACTIVE' },
            orderBy: { created_at: 'desc' },
            select: { id: true, timezone: true },
          });
          if (activeArc) {
            targetArcId = activeArc.id;
            targetTimezone = activeArc.timezone;
          }
        }

        const txEvents: Array<{ event: string; payload: Record<string, any> }> = [];

        if (targetArcId && mins > 0) {
          const points = this.scoringService.calculateDeepWorkPoints(mins);

          if (points > 0) {
            const scoreRes = await this.scoringService.applyScoreDelta(
              {
                userId,
                arcId: targetArcId,
                delta: points,
                reason: `Deep work focus session: ${mins} minutes`,
              },
              tx,
            );
            if (scoreRes?.pendingEvents) {
              txEvents.push(...scoreRes.pendingEvents);
            }
          }

          await tx.userStats.upsert({
            where: { arc_id: targetArcId },
            create: {
              user_id: userId,
              arc_id: targetArcId,
              total_deep_work_minutes: mins,
            },
            update: {
              total_deep_work_minutes: { increment: mins },
            },
          });

          const targetDate =
            session.task?.scheduled_date ||
            getLocalDateString(endedAt, targetTimezone);

          await tx.arcDay.upsert({
            where: {
              arc_id_date: {
                arc_id: targetArcId,
                date: targetDate,
              },
            },
            create: {
              arc_id: targetArcId,
              date: targetDate,
              deep_work_minutes: mins,
              score_delta: points,
            },
            update: {
              deep_work_minutes: { increment: mins },
              ...(points > 0 ? { score_delta: { increment: points } } : {}),
            },
          });
        }

        return {
          updated: completedSession,
          durationMinutes: mins,
          pendingEvents: txEvents,
        };
      });

    for (const evt of pendingEvents) {
      this.eventEmitter.emit(evt.event, evt.payload);
    }

    this.eventEmitter.emit(DOMAIN_EVENTS.FOCUS_COMPLETED, {
      userId,
      sessionId,
      durationMinutes,
    });

    return updated;
  }

  async cancelFocusSession(userId: string, sessionId: string) {
    const session = await this.prisma.focusSession.findUnique({
      where: { id: sessionId },
    });

    if (!session || session.user_id !== userId) {
      throw new NotFoundException({
        code: 'FOCUS_SESSION_NOT_FOUND',
        message: 'Focus session not found',
      });
    }

    if (session.status !== FocusStatus.ACTIVE) {
      throw new BadRequestException({
        code: 'FOCUS_SESSION_ALREADY_RESOLVED',
        message: `Focus session is already in status ${session.status}`,
      });
    }

    return this.prisma.focusSession.update({
      where: { id: sessionId },
      data: {
        status: FocusStatus.CANCELLED,
        ended_at: new Date(),
      },
    });
  }

  async listFocusSessions(userId: string) {
    return this.prisma.focusSession.findMany({
      where: { user_id: userId },
      include: { task: true },
      orderBy: { started_at: 'desc' },
    });
  }
}
