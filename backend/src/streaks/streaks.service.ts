import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DOMAIN_EVENTS } from '../common/constants/events';

@Injectable()
export class StreaksService {
  private readonly logger = new Logger(StreaksService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  /**
   * Resets streak to 0 (e.g. on skip, abandon, or missed day closure).
   */
  async breakStreak(
    userId: string,
    arcId: string,
    reason: string,
    tx?: Prisma.TransactionClient,
  ) {
    const execute = async (db: Prisma.TransactionClient) => {
      const stats = await db.userStats.findUnique({
        where: { arc_id: arcId },
      });

      const previousStreak = stats?.current_streak || 0;

      const updated = await db.userStats.upsert({
        where: { arc_id: arcId },
        create: {
          user_id: userId,
          arc_id: arcId,
          current_streak: 0,
          longest_streak: 0,
        },
        update: {
          current_streak: 0,
        },
      });

      return { updated, previousStreak };
    };

    const { updated, previousStreak } = tx
      ? await execute(tx)
      : await this.prisma.$transaction(execute);

    const pendingEvents: Array<{ event: string; payload: Record<string, any> }> = [];
    if (previousStreak > 0) {
      pendingEvents.push({
        event: DOMAIN_EVENTS.STREAK_BROKEN,
        payload: {
          userId,
          arcId,
          previousStreak,
          reason,
        },
      });
    }

    if (!tx) {
      for (const evt of pendingEvents) {
        this.eventEmitter.emit(evt.event, evt.payload);
      }
    }

    return Object.assign(updated, { pendingEvents: tx ? pendingEvents : [] });
  }

  /**
   * Increments streak upon successful daily closure.
   */
  async recordSuccessfulDay(
    userId: string,
    arcId: string,
    dateStr: string,
    tx?: Prisma.TransactionClient,
  ) {
    const execute = async (db: Prisma.TransactionClient) => {
      const stats = await db.userStats.findUnique({
        where: { arc_id: arcId },
      });

      const currentStreak = (stats?.current_streak || 0) + 1;
      const longestStreak = Math.max(stats?.longest_streak || 0, currentStreak);

      const updated = await db.userStats.upsert({
        where: { arc_id: arcId },
        create: {
          user_id: userId,
          arc_id: arcId,
          current_streak: 1,
          longest_streak: 1,
          last_active_date: dateStr,
        },
        update: {
          current_streak: currentStreak,
          longest_streak: longestStreak,
          last_active_date: dateStr,
        },
      });

      return { updated, currentStreak, longestStreak };
    };

    const { updated, currentStreak, longestStreak } = tx
      ? await execute(tx)
      : await this.prisma.$transaction(execute);

    const pendingEvents: Array<{ event: string; payload: Record<string, any> }> = [
      {
        event: DOMAIN_EVENTS.SCORE_UPDATED,
        payload: {
          userId,
          arcId,
          currentStreak,
          longestStreak,
        },
      },
    ];

    const milestones = [3, 7, 14, 21, 30, 50, 75, 100, 150, 365];
    if (milestones.includes(currentStreak)) {
      pendingEvents.push({
        event: DOMAIN_EVENTS.STREAK_MILESTONE,
        payload: {
          userId,
          arcId,
          milestone: currentStreak,
        },
      });
    }

    if (!tx) {
      for (const evt of pendingEvents) {
        this.eventEmitter.emit(evt.event, evt.payload);
      }
    }

    return Object.assign(updated, { pendingEvents: tx ? pendingEvents : [] });
  }
}
