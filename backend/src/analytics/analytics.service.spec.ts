import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { AnalyticsService } from './analytics.service';

describe('AnalyticsService (War Report IDOR Protection)', () => {
  let analyticsService: AnalyticsService;
  let mockPrisma: any;
  let mockActivity: any;

  beforeEach(() => {
    mockPrisma = {
      arc: { findUnique: jest.fn() },
      task: { findMany: jest.fn().mockResolvedValue([]) },
      focusSession: { findMany: jest.fn().mockResolvedValue([]) },
      accountabilityFinding: { findMany: jest.fn().mockResolvedValue([]) },
      accountabilityTag: { findMany: jest.fn().mockResolvedValue([]) },
    };
    mockActivity = { getActivityGraph: jest.fn() };
    analyticsService = new AnalyticsService(mockPrisma, mockActivity);
  });

  it('should allow owner to retrieve war report scoped to user and arc', async () => {
    mockPrisma.arc.findUnique.mockResolvedValue({
      id: 'arc-1',
      user_id: 'user-a',
      user_stats: { current_score: 50, current_streak: 3, longest_streak: 5 },
    });

    const report = await analyticsService.getWarReport('user-a', 'arc-1');

    expect(report.score).toBe(50);
    expect(mockPrisma.focusSession.findMany).toHaveBeenCalledWith({
      where: {
        user_id: 'user-a',
        status: 'COMPLETED',
        task: { arc_id: 'arc-1' },
      },
    });
  });

  it('should reject another user with ForbiddenException', async () => {
    mockPrisma.arc.findUnique.mockResolvedValue({
      id: 'arc-1',
      user_id: 'user-a',
      user_stats: null,
    });

    await expect(analyticsService.getWarReport('user-b', 'arc-1')).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('should throw NotFoundException for non-existent arc', async () => {
    mockPrisma.arc.findUnique.mockResolvedValue(null);

    await expect(analyticsService.getWarReport('user-a', 'missing-arc')).rejects.toThrow(
      NotFoundException,
    );
  });
});
