import { ForbiddenException } from '@nestjs/common';
import { AccountabilityService } from './accountability.service';

describe('AccountabilityService (P1-A Chain, Scoping & Deduplication)', () => {
  let service: AccountabilityService;
  let mockPrisma: any;
  let mockEventEmitter: any;

  beforeEach(() => {
    mockPrisma = {
      $transaction: jest.fn((cb) => cb(mockPrisma)),
      arc: { findUnique: jest.fn().mockResolvedValue({ id: 'arc-1', user_id: 'user-1' }) },
      userStats: { findUnique: jest.fn().mockResolvedValue({ total_completed: 5, total_skipped: 0, total_abandoned: 0, current_streak: 0, total_deep_work_minutes: 0 }) },
      task: { findMany: jest.fn() },
      taskEvent: { count: jest.fn().mockResolvedValue(0) },
      accountabilityFinding: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation(({ data }) => ({ id: 'f-1', ...data })),
      },
      accountabilityTag: {
        upsert: jest.fn().mockImplementation(({ create }) => ({ id: 'tag-1', ...create })),
      },
    };
    mockEventEmitter = { emit: jest.fn() };
    service = new AccountabilityService(mockPrisma, mockEventEmitter);
  });

  it('should trigger RESCHEDULE_ADDICT across a 3-hop rescheduled_from_task_id chain and deduplicate repeated runs', async () => {
    mockPrisma.task.findMany.mockResolvedValue([
      { id: 't0', rescheduled_from_task_id: null, verification_status: 'UNVERIFIED', events: [] },
      { id: 't1', rescheduled_from_task_id: 't0', verification_status: 'UNVERIFIED', events: [] },
      { id: 't2', rescheduled_from_task_id: 't1', verification_status: 'UNVERIFIED', events: [] },
      { id: 't3', rescheduled_from_task_id: 't2', verification_status: 'UNVERIFIED', events: [] },
    ]);

    const first = await service.evaluateUser('user-1', 'arc-1');
    expect(first.findings).toHaveLength(1);
    expect(first.findings[0].type).toBe('RESCHEDULE_PATTERN');
    expect(first.assignedTags[0].tag).toBe('RESCHEDULE_ADDICT');

    // Second run with identical facts should NOT create a duplicate finding
    mockPrisma.accountabilityFinding.findFirst.mockResolvedValue({
      id: 'f-1',
      facts: JSON.stringify({ task_rescheduled_count: 3 }),
    });
    const second = await service.evaluateUser('user-1', 'arc-1');
    expect(second.findings).toHaveLength(0);
  });

  it('should scope recentSkips to arcId and reject cross-user access', async () => {
    mockPrisma.task.findMany.mockResolvedValue([]);
    await service.evaluateUser('user-1', 'arc-1');

    expect(mockPrisma.taskEvent.count).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          task: { arc_id: 'arc-1' },
        }),
      }),
    );

    mockPrisma.arc.findUnique.mockResolvedValue({ id: 'arc-1', user_id: 'other-user' });
    await expect(service.evaluateUser('user-1', 'arc-1')).rejects.toThrow(ForbiddenException);
  });
});
