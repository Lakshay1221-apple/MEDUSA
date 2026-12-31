import { AuthService } from './auth.service';
import { ConflictException, UnauthorizedException } from '@nestjs/common';
import * as bcrypt from 'bcryptjs';

describe('AuthService', () => {
  let authService: AuthService;
  let mockPrisma: any;
  let mockJwtService: any;
  let mockConfig: any;

  beforeEach(() => {
    mockPrisma = {
      $transaction: jest.fn((cb) => cb(mockPrisma)),
      user: {
        findUnique: jest.fn(),
        create: jest.fn(),
      },
      refreshToken: {
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    mockJwtService = {
      sign: jest.fn().mockReturnValue('mock_access_token'),
    };
    mockConfig = {
      get: jest.fn((key, def) => {
        if (key === 'jwt.secret') return 'test_jwt_secret_1234567890';
        if (key === 'jwt.refreshSecret') return 'test_refresh_secret_1234567890';
        return def;
      }),
    };

    authService = new AuthService(mockPrisma, mockJwtService, mockConfig);
  });

  describe('signup', () => {
    it('should create user and return tokens', async () => {
      mockPrisma.user.findUnique.mockResolvedValue(null);
      mockPrisma.user.create.mockResolvedValue({
        id: 'user-1',
        name: 'Test User',
        email: 'test@medusa.app',
        password_hash: 'hashed_pwd',
        timezone: 'UTC',
        commitment_phrase: 'I ACCEPT THE COST',
      });

      const res = await authService.signup({
        name: 'Test User',
        email: 'test@medusa.app',
        password: 'password123',
      });

      expect(res.user.email).toBe('test@medusa.app');
      expect(res.tokens.access_token).toBe('mock_access_token');
      expect(res.tokens.refresh_token).toBeDefined();
    });

    it('should throw ConflictException if email already exists', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({ id: 'existing-id' });

      await expect(
        authService.signup({
          name: 'Test User',
          email: 'test@medusa.app',
          password: 'password123',
        }),
      ).rejects.toThrow(ConflictException);
    });
  });

  describe('login', () => {
    it('should authenticate user and return tokens when credentials match', async () => {
      const passwordHash = await bcrypt.hash('password123', 10);
      mockPrisma.user.findUnique.mockResolvedValue({
        id: 'user-1',
        email: 'test@medusa.app',
        password_hash: passwordHash,
      });

      const res = await authService.login({
        email: 'test@medusa.app',
        password: 'password123',
      });

      expect(res.tokens.access_token).toBe('mock_access_token');
    });

    it('should throw UnauthorizedException if password does not match', async () => {
      const passwordHash = await bcrypt.hash('password123', 10);
      mockPrisma.user.findUnique.mockResolvedValue({
        id: 'user-1',
        email: 'test@medusa.app',
        password_hash: passwordHash,
      });

      await expect(
        authService.login({
          email: 'test@medusa.app',
          password: 'wrongpassword',
        }),
      ).rejects.toThrow(UnauthorizedException);
    });
  });

  describe('refresh', () => {
    it('should reject concurrent refresh when token is already claimed', async () => {
      mockPrisma.refreshToken.findUnique.mockResolvedValue({
        id: 'rt-1',
        user_id: 'user-1',
        is_revoked: false,
        expires_at: new Date(Date.now() + 60_000),
        user: { id: 'user-1', email: 'test@medusa.app' },
      });
      mockPrisma.refreshToken.updateMany.mockResolvedValue({ count: 0 });

      await expect(
        authService.refresh({ refresh_token: 'raw-token' }),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('should revoke all user tokens when refresh token reuse is detected', async () => {
      mockPrisma.refreshToken.findUnique.mockResolvedValue({
        id: 'rt-1',
        user_id: 'user-1',
        is_revoked: true,
        expires_at: new Date(Date.now() + 60_000),
        user: { id: 'user-1', email: 'test@medusa.app' },
      });

      await expect(
        authService.refresh({ refresh_token: 'reused-token' }),
      ).rejects.toThrow(UnauthorizedException);

      expect(mockPrisma.refreshToken.updateMany).toHaveBeenCalledWith({
        where: { user_id: 'user-1', is_revoked: false },
        data: { is_revoked: true },
      });
    });
  });
});
