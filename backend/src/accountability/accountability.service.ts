import { Injectable, Logger, ForbiddenException } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DOMAIN_EVENTS } from '../common/constants/events';
import { AccountabilityRuleEngine, UserBehaviorMetrics } from './rule-engine';

@Injectable()
export class AccountabilityService {
  private readonly logger = new Logger(AccountabilityService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  /**
   * Analyzes actual behavior data and creates findings & behavioral tags.
   */
  async evaluateUser(userId: string, arcId: string) {
    const arc = await this.prisma.arc.findUnique({
      where: { id: arcId },
      select: { id: true, user_id: true },
    });
    if (!arc || arc.user_id !== userId) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'Access to this arc is forbidden',
      });
    }

    const stats = await this.prisma.userStats.findUnique({
      where: { arc_id: arcId },
    });

    const tasks = await this.prisma.task.findMany({
      where: { arc_id: arcId, user_id: userId },
      include: { events: true },
    });

    // Traverse reschedule chains (rescheduled_from_task_id) with cycle protection
    const taskMap = new Map(tasks.map((t) => [t.id, t]));
    let maxReschedules = 0;
    for (const t of tasks) {
      let cur: typeof t | undefined = t;
      const visited = new Set<string>();
      let chainReschedules = 0;

      while (cur?.rescheduled_from_task_id && !visited.has(cur.id)) {
        visited.add(cur.id);
        const prev = taskMap.get(cur.rescheduled_from_task_id);
        if (!prev) break;
        chainReschedules++;
        cur = prev;
      }

      if (chainReschedules > maxReschedules) {
        maxReschedules = chainReschedules;
      }
    }

    // Recent skips count in last 7 days scoped to this arc
    const sevenDaysAgo = new Date();
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
    const recentSkips = await this.prisma.taskEvent.count({
      where: {
        user_id: userId,
        event_type: 'TASK_SKIPPED',
        occurred_at: { gte: sevenDaysAgo },
        task: { arc_id: arcId },
      },
    });

    const githubVerifiedCount = tasks.filter(
      (t) => t.verification_status === 'VERIFIED',
    ).length;

    const metrics: UserBehaviorMetrics = {
      userId,
      arcId,
      totalCompleted: stats?.total_completed || 0,
      totalSkipped: stats?.total_skipped || 0,
      totalAbandoned: stats?.total_abandoned || 0,
      currentStreak: stats?.current_streak || 0,
      deepWorkMinutes: stats?.total_deep_work_minutes || 0,
      githubVerifiedTasks: githubVerifiedCount,
      maxReschedulesOnSingleTask: maxReschedules,
      recentSkipsCount: recentSkips,
    };

    const findings = AccountabilityRuleEngine.evaluate(metrics);

    const { savedFindings, assignedTags, pendingEvents } =
      await this.prisma.$transaction(async (tx) => {
        const saved: any[] = [];
        const tags: any[] = [];
        const events: Array<{ event: string; payload: Record<string, any> }> = [];

        for (const f of findings) {
          const serializedFacts = JSON.stringify(f.facts);
          const existing = await tx.accountabilityFinding.findFirst({
            where: {
              user_id: userId,
              arc_id: arcId,
              type: f.type,
            },
            orderBy: { created_at: 'desc' },
          });

          if (!existing || existing.facts !== serializedFacts) {
            const finding = await tx.accountabilityFinding.create({
              data: {
                user_id: userId,
                arc_id: arcId,
                type: f.type,
                severity: f.severity,
                facts: serializedFacts,
                message: f.message,
              },
            });
            saved.push(finding);
          }

          if (f.tagToAssign) {
            const tag = await tx.accountabilityTag.upsert({
              where: {
                user_id_tag: {
                  user_id: userId,
                  tag: f.tagToAssign,
                },
              },
              create: {
                user_id: userId,
                tag: f.tagToAssign,
                evidence: serializedFacts,
                active: true,
              },
              update: {
                active: true,
                evidence: serializedFacts,
              },
            });
            tags.push(tag);

            events.push({
              event: DOMAIN_EVENTS.TAG_ASSIGNED,
              payload: {
                userId,
                tag: f.tagToAssign,
                facts: f.facts,
              },
            });
          }
        }

        return { savedFindings: saved, assignedTags: tags, pendingEvents: events };
      });

    for (const evt of pendingEvents) {
      this.eventEmitter.emit(evt.event, evt.payload);
    }

    return {
      findings: savedFindings,
      assignedTags,
    };
  }

  async listTags(userId: string) {
    return this.prisma.accountabilityTag.findMany({
      where: { user_id: userId, active: true },
      orderBy: { assigned_at: 'desc' },
    });
  }

  async listFindings(userId: string, arcId: string) {
    const arc = await this.prisma.arc.findUnique({
      where: { id: arcId },
      select: { id: true, user_id: true },
    });
    if (!arc || arc.user_id !== userId) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'Access to this arc is forbidden',
      });
    }

    return this.prisma.accountabilityFinding.findMany({
      where: { user_id: userId, arc_id: arcId },
      orderBy: { created_at: 'desc' },
    });
  }
}
