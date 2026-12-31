import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  OnGatewayInit,
  OnGatewayConnection,
  OnGatewayDisconnect,
  ConnectedSocket,
  MessageBody,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import { DOMAIN_EVENTS } from '../common/constants/events';
import { PrismaService } from '../database/prisma.service';

@WebSocketGateway({
  cors: {
    origin: '*',
  },
  namespace: 'realtime',
})
export class RealtimeGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect
{
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(RealtimeGateway.name);

  constructor(
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly prisma: PrismaService,
  ) {}

  afterInit(server: Server) {
    server.use(async (client: Socket, next) => {
      try {
        const userId = await this.authenticateSocket(client);
        client.data.userId = userId;
        next();
      } catch (err) {
        next(new Error('Unauthorized'));
      }
    });
  }

  async handleConnection(client: Socket) {
    try {
      if (!client.data?.userId) {
        client.data.userId = await this.authenticateSocket(client);
      }
      await client.join(`user:${client.data.userId}`);
      this.logger.log(`Authenticated WS client connected: ${client.id}`);
    } catch (error) {
      this.logger.warn(`Rejected WS connection ${client.id}: ${error.message}`);
      client.disconnect(true);
    }
  }

  private async authenticateSocket(client: Socket): Promise<string> {
    const token = this.extractToken(client);
    if (!token) {
      throw new Error('Missing authentication token');
    }

    const secret = this.configService.get<string>('jwt.secret');
    if (!secret) {
      throw new Error('JWT secret not configured');
    }

    const payload = await this.jwtService.verifyAsync<{ sub: string; email?: string }>(
      token,
      { secret },
    );

    if (!payload?.sub) {
      throw new Error('Invalid token claims');
    }

    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
      select: { id: true },
    });

    if (!user) {
      throw new Error('User not found');
    }

    return user.id;
  }

  handleDisconnect(client: Socket) {
    this.logger.log(`Client disconnected: ${client.id}`);
  }

  @SubscribeMessage('join_workspace')
  async handleJoinWorkspace(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { workspaceId?: string },
  ) {
    const authUserId = client.data?.userId as string | undefined;
    if (!authUserId) {
      client.disconnect(true);
      return { status: 'error', message: 'Unauthorized' };
    }

    const workspaceId = data?.workspaceId;
    if (!workspaceId || typeof workspaceId !== 'string') {
      return { status: 'error', message: 'Invalid workspace' };
    }

    const membership = await this.prisma.workspaceMember.findUnique({
      where: {
        workspace_id_user_id: {
          workspace_id: workspaceId,
          user_id: authUserId,
        },
      },
      select: { id: true },
    });

    if (!membership) {
      return { status: 'error', message: 'Forbidden' };
    }

    await client.join(`workspace:${workspaceId}`);
    return { status: 'joined', room: `workspace:${workspaceId}` };
  }

  @SubscribeMessage('join_user')
  async handleJoinUser(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { userId?: string },
  ) {
    const authUserId = client.data?.userId as string | undefined;
    if (!authUserId) {
      client.disconnect(true);
      return { status: 'error', message: 'Unauthorized' };
    }

    if (data?.userId && data.userId !== authUserId) {
      return { status: 'error', message: 'Forbidden' };
    }

    await client.join(`user:${authUserId}`);
    return { status: 'joined', room: `user:${authUserId}` };
  }

  @OnEvent(DOMAIN_EVENTS.SCORE_UPDATED)
  handleScoreUpdated(payload: any) {
    if (this.server && payload?.userId) {
      this.server.to(`user:${payload.userId}`).emit('SCORE_UPDATED', payload);
    }
  }

  @OnEvent(DOMAIN_EVENTS.STREAK_MILESTONE)
  handleStreakMilestone(payload: any) {
    if (this.server && payload?.userId) {
      this.server.to(`user:${payload.userId}`).emit('STREAK_MILESTONE', payload);
    }
  }

  @OnEvent(DOMAIN_EVENTS.ACHIEVEMENT_UNLOCKED)
  handleAchievementUnlocked(payload: any) {
    if (this.server && payload?.userId) {
      this.server.to(`user:${payload.userId}`).emit('ACHIEVEMENT_UNLOCKED', payload);
    }
  }

  private extractToken(client: Socket): string | null {
    const authToken = client.handshake?.auth?.token;
    if (typeof authToken === 'string' && authToken.trim().length > 0) {
      return authToken.replace(/^Bearer\s+/i, '').trim();
    }

    const headerAuth = client.handshake?.headers?.authorization;
    if (typeof headerAuth === 'string' && headerAuth.startsWith('Bearer ')) {
      return headerAuth.slice(7).trim();
    }

    return null;
  }
}
