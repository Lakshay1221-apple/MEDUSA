import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/database/prisma.service';
import { AuthService } from '../src/auth/auth.service';
import { FocusService } from '../src/focus/focus.service';
import { HabitsService } from '../src/habits/habits.service';
import { TasksService } from '../src/tasks/tasks.service';
import { StreaksService } from '../src/streaks/streaks.service';
import { AccountabilityService } from '../src/accountability/accountability.service';
import { SchedulingService } from '../src/scheduling/scheduling.service';
import { GithubService } from '../src/github/github.service';
import { HabitFrequency, TaskStatus } from '@prisma/client';

describe('MEDUSA P1-A Live PostgreSQL Domain Correctness Suite', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let authService: AuthService;
  let focusService: FocusService;
  let habitsService: HabitsService;
  let tasksService: TasksService;
  let streaksService: StreaksService;
  let accountabilityService: AccountabilityService;
  let schedulingService: SchedulingService;
  let githubService: GithubService;

  let userA: any;
  let userB: any;
  let arcA: any;
  let arcA2: any;
  let categoryA: any;

  beforeAll(async () => {
    const dbUrl = process.env.DATABASE_URL || '';
    if (!dbUrl.includes('medusa_test') && !dbUrl.includes('55432')) {
      throw new Error(`Refusing to run against non-test DATABASE_URL: ${dbUrl}`);
    }

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    await app.init();

    prisma = app.get(PrismaService);
    authService = app.get(AuthService);
    focusService = app.get(FocusService);
    habitsService = app.get(HabitsService);
    tasksService = app.get(TasksService);
    streaksService = app.get(StreaksService);
    accountabilityService = app.get(AccountabilityService);
    schedulingService = app.get(SchedulingService);
    githubService = app.get(GithubService);
  });

  afterAll(async () => {
    if (prisma) await cleanDatabase();
    if (app) await app.close();
  });

  async function cleanDatabase() {
    await prisma.scheduleItem.deleteMany();
    await prisma.schedulePlan.deleteMany();
    await prisma.scoreEvent.deleteMany();
    await prisma.taskEvent.deleteMany();
    await prisma.taskRevision.deleteMany();
    await prisma.taskDependency.deleteMany();
    await prisma.focusSession.deleteMany();
    await prisma.task.deleteMany();
    await prisma.habit.deleteMany();
    await prisma.accountabilityFinding.deleteMany();
    await prisma.accountabilityTag.deleteMany();
    await prisma.userAchievement.deleteMany();
    await prisma.notification.deleteMany();
    await prisma.notificationPreference.deleteMany();
    await prisma.arcDay.deleteMany();
    await prisma.userStats.deleteMany();
    await prisma.arc.deleteMany();
    await prisma.category.deleteMany();
    await prisma.workspaceMember.deleteMany();
    await prisma.workspace.deleteMany();
    await prisma.refreshToken.deleteMany();
    await prisma.user.deleteMany();
  }

  beforeEach(async () => {
    await cleanDatabase();
    const sA = await authService.signup({
      name: 'P1A Alpha',
      email: 'p1a-alpha@medusa.test',
      password: 'Password123!',
    });
    userA = sA.user;

    const sB = await authService.signup({
      name: 'P1A Bravo',
      email: 'p1a-bravo@medusa.test',
      password: 'Password123!',
    });
    userB = sB.user;

    categoryA = await prisma.category.create({
      data: { user_id: userA.id, name: 'Engineering', slug: 'engineering' },
    });

    arcA = await prisma.arc.create({
      data: {
        user_id: userA.id,
        name: 'P1A Arc 1',
        start_date: new Date('2026-09-01T00:00:00Z'),
        end_date: new Date('2026-09-05T00:00:00Z'),
        daily_capacity_minutes: 120,
        weekly_capacity_minutes: 500,
        status: 'ACTIVE',
      },
    });
    await prisma.userStats.create({ data: { user_id: userA.id, arc_id: arcA.id } });

    arcA2 = await prisma.arc.create({
      data: {
        user_id: userA.id,
        name: 'P1A Arc 2',
        start_date: new Date('2026-10-01T00:00:00Z'),
        end_date: new Date('2026-10-10T00:00:00Z'),
        status: 'PLANNED',
      },
    });
    await prisma.userStats.create({ data: { user_id: userA.id, arc_id: arcA2.id } });
  });

  it('Workstream A: Focus server-authoritative duration, unlinked session, and concurrent completion guard', async () => {
    // Create an unlinked focus session started 31 minutes ago
    const session = await prisma.focusSession.create({
      data: {
        user_id: userA.id,
        task_id: null,
        status: 'ACTIVE',
        started_at: new Date(Date.now() - 31 * 60 * 1000),
      },
    });

    // Client tries to pass 999999 seconds -> must be ignored; concurrent calls -> only 1 succeeds
    const results = await Promise.allSettled([
      focusService.completeFocusSession(userA.id, session.id, { duration_seconds: 999999 }),
      focusService.completeFocusSession(userA.id, session.id, { duration_seconds: 999999 }),
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);

    const dbSession = await prisma.focusSession.findUnique({ where: { id: session.id } });
    expect(dbSession?.duration_seconds).toBeLessThan(2000);

    const stats = await prisma.userStats.findUnique({ where: { arc_id: arcA.id } });
    expect(stats?.total_deep_work_minutes).toBe(31);
    expect(stats?.current_score).toBe(2); // floor(31 / 15) = 2 pts
  });

  it('Workstream B: GitHub bonus gated on VERIFIED and awarded at most once', async () => {
    await githubService.connectGithub(userA.id, {
      github_username: 'alpha-dev',
      oauth_token: 'gho_valid_token_12345',
    });

    const ghTask = await tasksService.createTask(userA.id, {
      arc_id: arcA.id,
      title: 'Implement OAuth',
      category_id: categoryA.id,
      difficulty: 1,
      scheduled_date: '2026-09-02',
      status: TaskStatus.PENDING,
      verification_type: 'GITHUB_COMMIT',
    });

    // Manual completion before verification must award +10 only (NOT +25)
    const comp = await tasksService.completeTask(userA.id, ghTask.id);
    expect(comp.scoreDelta).toBe(10);

    // Verify today twice -> +15 awarded once
    const v1 = await githubService.verifyToday(userA.id, arcA.id, '2026-09-02');
    const v2 = await githubService.verifyToday(userA.id, arcA.id, '2026-09-02');
    expect(v1.verifiedTaskIds).toEqual([ghTask.id]);
    expect(v2.verifiedTaskIds).toEqual([]);

    const stats = await prisma.userStats.findUnique({ where: { arc_id: arcA.id } });
    expect(stats?.current_score).toBe(25); // 10 + 15
  });

  it('Workstream C: Habit +5 scoring, ArcDay planned counters, idempotency, and cross-user rejection', async () => {
    await expect(
      habitsService.generateDailyHabitOccurrences(userB.id, arcA.id, '2026-09-02'),
    ).rejects.toThrow();

    await habitsService.createHabit(userA.id, {
      arc_id: arcA.id,
      title: 'Daily Algorithms',
      category_id: categoryA.id,
      frequency: HabitFrequency.DAILY,
      estimated_minutes: 45,
    });

    const g1 = await habitsService.generateDailyHabitOccurrences(userA.id, arcA.id, '2026-09-02');
    const g2 = await habitsService.generateDailyHabitOccurrences(userA.id, arcA.id, '2026-09-02');
    expect(g1.generatedCount).toBe(1);
    expect(g2.generatedCount).toBe(0);

    const arcDay = await prisma.arcDay.findUnique({
      where: { arc_id_date: { arc_id: arcA.id, date: '2026-09-02' } },
    });
    expect(arcDay?.planned_tasks).toBe(1);
    expect(arcDay?.planned_minutes).toBe(45);

    const comp = await tasksService.completeTask(userA.id, g1.tasks[0].id);
    expect(comp.scoreDelta).toBe(5); // Habit points = +5
  });

  it('Workstream D: Streak consecutive-day continuity, duplicate/out-of-order rejection, and gap reset', async () => {
    await streaksService.recordSuccessfulDay(userA.id, arcA.id, '2026-09-01');
    await streaksService.recordSuccessfulDay(userA.id, arcA.id, '2026-09-02');
    // Duplicate & out-of-order must not increment
    await streaksService.recordSuccessfulDay(userA.id, arcA.id, '2026-09-02');
    await streaksService.recordSuccessfulDay(userA.id, arcA.id, '2026-09-01');

    let stats = await prisma.userStats.findUnique({ where: { arc_id: arcA.id } });
    expect(stats?.current_streak).toBe(2);

    // Gap (skipping Sep 3) resets streak to 1
    await streaksService.recordSuccessfulDay(userA.id, arcA.id, '2026-09-04');
    stats = await prisma.userStats.findUnique({ where: { arc_id: arcA.id } });
    expect(stats?.current_streak).toBe(1);
    expect(stats?.longest_streak).toBe(2);
  });

  it('Workstream E: Accountability RESCHEDULE_ADDICT chain, arc-scoped skips, and finding deduplication', async () => {
    // 3-hop reschedule chain
    let t = await tasksService.createTask(userA.id, {
      arc_id: arcA.id,
      title: 'Procrastinated Task',
      category_id: categoryA.id,
      scheduled_date: '2026-09-01',
      status: TaskStatus.PENDING,
    });
    for (let i = 2; i <= 4; i++) {
      const res = await tasksService.rescheduleTask(userA.id, t.id, {
        scheduled_date: `2026-09-0${i}`,
      });
      t = res.rescheduledTask as any;
    }

    // 3 skips in arcA2 must NOT trigger EXCUSE_PATTERN on arcA
    for (let i = 1; i <= 3; i++) {
      const otherTask = await tasksService.createTask(userA.id, {
        arc_id: arcA2.id,
        title: `Arc2 Skip ${i}`,
        category_id: categoryA.id,
        scheduled_date: `2026-10-0${i}`,
        status: TaskStatus.PENDING,
      });
      await tasksService.skipTask(userA.id, otherTask.id, {
        reason_code: 'BURNOUT',
        commitment_phrase: 'I ACCEPT THE COST',
      });
    }

    const eval1 = await accountabilityService.evaluateUser(userA.id, arcA.id);
    expect(eval1.findings.map((f) => f.type)).toEqual(['RESCHEDULE_PATTERN']);
    expect(eval1.assignedTags.map((tag) => tag.tag)).toEqual(['RESCHEDULE_ADDICT']);

    // Second evaluation with unchanged facts must not duplicate finding
    const eval2 = await accountabilityService.evaluateUser(userA.id, arcA.id);
    expect(eval2.findings).toHaveLength(0);
  });

  it('Workstream F: AutoScheduler weekly/daily capacity, habit reservation, user_modified pinning, and ArcDay counters', async () => {
    await habitsService.createHabit(userA.id, {
      arc_id: arcA.id,
      title: 'Daily Habit',
      category_id: categoryA.id,
      frequency: HabitFrequency.DAILY,
      estimated_minutes: 60, // Reserves 60m/day out of 120m daily capacity -> 60m/day left
    });

    const t1 = await tasksService.createTask(userA.id, {
      arc_id: arcA.id,
      title: 'User Created Backlog 1',
      category_id: categoryA.id,
      estimated_minutes: 60,
    });
    expect(t1.user_modified).toBe(false);

    const t2 = await tasksService.createTask(userA.id, {
      arc_id: arcA.id,
      title: 'User Created Backlog 2',
      category_id: categoryA.id,
      estimated_minutes: 60,
    });

    const plan: any = await schedulingService.generateSchedulePlan(userA.id, { arc_id: arcA.id });
    expect(plan.items).toHaveLength(2);
    // Because 60m/day is reserved by Daily Habit, t1 and t2 must be on DIFFERENT days!
    expect(plan.items[0].date).not.toBe(plan.items[1].date);

    await schedulingService.acceptSchedulePlan(userA.id, plan.id);
    const day1 = await prisma.arcDay.findUnique({
      where: { arc_id_date: { arc_id: arcA.id, date: plan.items[0].date } },
    });
    expect(day1?.planned_tasks).toBe(1);
    expect(day1?.planned_minutes).toBe(60);
  });
});
