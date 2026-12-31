import { RealtimeGateway } from './realtime.gateway';
import { DOMAIN_EVENTS } from '../common/constants/events';

describe('RealtimeGateway (WebSocket Security)', () => {
  let gateway: RealtimeGateway;
  let mockJwtService: any;
  let mockConfigService: any;
  let mockPrisma: any;
  let mockServer: any;

  const makeClient = (overrides: any = {}) => ({
    id: 'socket-1',
    handshake: { auth: {}, headers: {} },
    data: {},
    join: jest.fn().mockResolvedValue(undefined),
    disconnect: jest.fn(),
    ...overrides,
  });

  beforeEach(() => {
    mockJwtService = {
      verifyAsync: jest.fn(),
    };
    mockConfigService = {
      get: jest.fn().mockReturnValue('test_jwt_secret_1234567890'),
    };
    mockPrisma = {
      user: { findUnique: jest.fn() },
      workspaceMember: { findUnique: jest.fn() },
    };
    mockServer = {
      to: jest.fn().mockReturnThis(),
      emit: jest.fn(),
    };

    gateway = new RealtimeGateway(mockJwtService, mockConfigService, mockPrisma);
    gateway.server = mockServer;
  });

  describe('handleConnection', () => {
    it('should disconnect client when token is missing', async () => {
      const client = makeClient();
      await gateway.handleConnection(client as any);

      expect(client.disconnect).toHaveBeenCalledWith(true);
      expect(client.join).not.toHaveBeenCalled();
    });

    it('should disconnect client when token is invalid or expired', async () => {
      const client = makeClient({ handshake: { auth: { token: 'bad-token' }, headers: {} } });
      mockJwtService.verifyAsync.mockRejectedValue(new Error('jwt expired'));

      await gateway.handleConnection(client as any);

      expect(client.disconnect).toHaveBeenCalledWith(true);
      expect(client.join).not.toHaveBeenCalled();
    });

    it('should disconnect client when user does not exist', async () => {
      const client = makeClient({ handshake: { auth: { token: 'valid-token' }, headers: {} } });
      mockJwtService.verifyAsync.mockResolvedValue({ sub: 'user-missing' });
      mockPrisma.user.findUnique.mockResolvedValue(null);

      await gateway.handleConnection(client as any);

      expect(client.disconnect).toHaveBeenCalledWith(true);
    });

    it('should authenticate valid token, set client.data.userId, and auto-join user room', async () => {
      const client = makeClient({ handshake: { auth: { token: 'valid-token' }, headers: {} } });
      mockJwtService.verifyAsync.mockResolvedValue({ sub: 'user-a' });
      mockPrisma.user.findUnique.mockResolvedValue({ id: 'user-a' });

      await gateway.handleConnection(client as any);

      expect(client.disconnect).not.toHaveBeenCalled();
      expect(client.data.userId).toBe('user-a');
      expect(client.join).toHaveBeenCalledWith('user:user-a');
    });
  });

  describe('Room Authorization', () => {
    it('should reject User A attempting to join User B room', async () => {
      const client = makeClient({ data: { userId: 'user-a' } });
      const res = await gateway.handleJoinUser(client as any, { userId: 'user-b' });

      expect(res.status).toBe('error');
      expect(client.join).not.toHaveBeenCalledWith('user:user-b');
    });

    it('should reject non-member attempting to join workspace room', async () => {
      const client = makeClient({ data: { userId: 'user-a' } });
      mockPrisma.workspaceMember.findUnique.mockResolvedValue(null);

      const res = await gateway.handleJoinWorkspace(client as any, { workspaceId: 'ws-1' });

      expect(res.status).toBe('error');
      expect(client.join).not.toHaveBeenCalledWith('workspace:ws-1');
    });

    it('should allow authorized workspace member to join workspace room', async () => {
      const client = makeClient({ data: { userId: 'user-a' } });
      mockPrisma.workspaceMember.findUnique.mockResolvedValue({ id: 'mem-1' });

      const res = await gateway.handleJoinWorkspace(client as any, { workspaceId: 'ws-1' });

      expect(res).toEqual({ status: 'joined', room: 'workspace:ws-1' });
      expect(client.join).toHaveBeenCalledWith('workspace:ws-1');
    });
  });

  describe('Event Scoping & Global Broadcast Removal', () => {
    it('should emit SCORE_UPDATED only to user room and NEVER broadcast SCORE_UPDATED_GLOBAL', () => {
      const payload = { userId: 'user-a', arcId: 'arc-1', delta: 10, newScore: 10, reason: 'Private task' };
      gateway.handleScoreUpdated(payload);

      expect(mockServer.to).toHaveBeenCalledWith('user:user-a');
      expect(mockServer.emit).toHaveBeenCalledTimes(1);
      expect(mockServer.emit).toHaveBeenCalledWith('SCORE_UPDATED', payload);
      expect(mockServer.emit).not.toHaveBeenCalledWith('SCORE_UPDATED_GLOBAL', expect.anything());
    });
  });
});
