import { FocusService } from './focus.service';
import { FocusStatus } from '@prisma/client';

describe('FocusService', () => {
  let focusService: FocusService;
  let mockPrisma: any;
  let mockScoring: any;
  let mockEventEmitter: any;

  beforeEach(() => {
    mockPrisma = {
      $transaction: jest.fn((cb) => cb(mockPrisma)),
      task: { findUnique: jest.fn().mockResolvedValue({ id: 'task-1', user_id: 'user-1' }) },
      arc: {
        findUnique: jest.fn().mockResolvedValue({ id: 'arc-1', timezone: 'UTC' }),
        findFirst: jest.fn().mockResolvedValue({ id: 'arc-1', timezone: 'UTC' }),
      },
      focusSession: {
        create: jest.fn().mockResolvedValue({ id: 'session-1', status: FocusStatus.ACTIVE }),
        findUnique: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      userStats: {
        update: jest.fn(),
        upsert: jest.fn(),
      },
      arcDay: { upsert: jest.fn() },
    };
    mockScoring = {
      calculateDeepWorkPoints: jest.fn().mockReturnValue(4),
      applyScoreDelta: jest.fn().mockResolvedValue({ pendingEvents: [] }),
    };
    mockEventEmitter = { emit: jest.fn() };

    focusService = new FocusService(mockPrisma, mockScoring, mockEventEmitter);
  });

  it('should start an active focus session', async () => {
    const session = await focusService.startFocusSession('user-1', { task_id: 'task-1' });
    expect(mockPrisma.focusSession.create).toHaveBeenCalled();
    expect(session.id).toBe('session-1');
  });

  it('should complete focus session, calculate duration, and apply deep work points', async () => {
    const startedAt = new Date(Date.now() - 3600 * 1000); // 60 mins ago
    mockPrisma.focusSession.findUnique.mockResolvedValue({
      id: 'session-1',
      user_id: 'user-1',
      status: FocusStatus.ACTIVE,
      started_at: startedAt,
      task: { id: 'task-1', arc_id: 'arc-1', scheduled_date: '2026-09-02' },
    });
    mockPrisma.focusSession.update.mockResolvedValue({
      id: 'session-1',
      status: FocusStatus.COMPLETED,
      duration_seconds: 3600,
    });

    const res = await focusService.completeFocusSession('user-1', 'session-1', { duration_seconds: 999999 });

    expect(mockScoring.applyScoreDelta).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        arcId: 'arc-1',
        delta: 4,
      }),
      expect.anything(),
    );
    expect(mockPrisma.focusSession.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          duration_seconds: expect.any(Number),
        }),
      }),
    );
    // Client-manipulated 999999 seconds must be ignored (~3600s server-side)
    const updateCall = mockPrisma.focusSession.updateMany.mock.calls[0][0];
    expect(updateCall.data.duration_seconds).toBeLessThan(3700);
    expect(mockPrisma.userStats.upsert).toHaveBeenCalled();
    expect(res.status).toBe(FocusStatus.COMPLETED);
  });

  it('should attribute standalone unlinked focus sessions to the active arc', async () => {
    const startedAt = new Date(Date.now() - 1800 * 1000); // 30 mins ago
    mockPrisma.focusSession.findUnique.mockResolvedValue({
      id: 'session-2',
      user_id: 'user-1',
      status: FocusStatus.ACTIVE,
      started_at: startedAt,
      task: null,
    });
    mockPrisma.focusSession.update.mockResolvedValue({
      id: 'session-2',
      status: FocusStatus.COMPLETED,
      duration_seconds: 1800,
    });

    await focusService.completeFocusSession('user-1', 'session-2');

    expect(mockPrisma.arc.findFirst).toHaveBeenCalled();
    expect(mockScoring.applyScoreDelta).toHaveBeenCalled();
    expect(mockPrisma.arcDay.upsert).toHaveBeenCalled();
  });
});
