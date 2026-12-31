import { validateEncryptionKey } from '../common/utils/crypto';

export function validateEnvironment(config: Record<string, unknown>) {
  const jwtSecret = config.JWT_SECRET;
  const jwtRefreshSecret = config.JWT_REFRESH_SECRET;
  const encryptionKey = config.ENCRYPTION_KEY;

  const errors: string[] = [];

  if (typeof jwtSecret !== 'string' || jwtSecret.trim().length < 16) {
    errors.push('JWT_SECRET must be set and at least 16 characters');
  }

  if (typeof jwtRefreshSecret !== 'string' || jwtRefreshSecret.trim().length < 16) {
    errors.push('JWT_REFRESH_SECRET must be set and at least 16 characters');
  }

  try {
    validateEncryptionKey(encryptionKey as string);
  } catch (err) {
    errors.push(err.message);
  }

  if (errors.length > 0) {
    throw new Error(`Configuration validation failed: ${errors.join('; ')}`);
  }

  return config;
}

export default () => ({
  port: parseInt(process.env.PORT, 10) || 3000,
  nodeEnv: process.env.NODE_ENV || 'development',
  apiPrefix: process.env.API_PREFIX || 'api/v1',
  database: {
    url: process.env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/medusa_db?schema=public',
  },
  redis: {
    url: process.env.REDIS_URL || 'redis://localhost:6379',
  },
  jwt: {
    secret: process.env.JWT_SECRET,
    expiration: process.env.JWT_EXPIRATION || '15m',
    refreshSecret: process.env.JWT_REFRESH_SECRET,
    refreshExpiration: process.env.JWT_REFRESH_EXPIRATION || '7d',
  },
  security: {
    encryptionKey: process.env.ENCRYPTION_KEY,
  },
  storage: {
    driver: process.env.STORAGE_DRIVER || 'local',
    localDir: process.env.STORAGE_LOCAL_DIR || './uploads',
    s3: {
      endpoint: process.env.S3_ENDPOINT || 'http://localhost:9000',
      bucket: process.env.S3_BUCKET || 'medusa-documents',
      accessKey: process.env.S3_ACCESS_KEY || 'minioadmin',
      secretKey: process.env.S3_SECRET_KEY || 'minioadmin',
      region: process.env.S3_REGION || 'us-east-1',
    },
  },
  github: {
    clientId: process.env.GITHUB_CLIENT_ID || 'mock_github_client_id',
    clientSecret: process.env.GITHUB_CLIENT_SECRET || 'mock_github_client_secret',
  },
  ai: {
    provider: process.env.LLM_PROVIDER || 'mock',
    apiKey: process.env.LLM_API_KEY || 'mock_llm_key',
  },
  webPush: {
    publicKey: process.env.WEB_PUSH_PUBLIC_KEY || '',
    privateKey: process.env.WEB_PUSH_PRIVATE_KEY || '',
    subject: process.env.WEB_PUSH_SUBJECT || 'mailto:admin@medusa.app',
  },
  scoring: {
    scheduledPoints: parseInt(process.env.SCORE_SCHEDULED_POINTS, 10) || 10,
    habitPoints: parseInt(process.env.SCORE_HABIT_POINTS, 10) || 5,
    skipPenalty: parseInt(process.env.SCORE_SKIP_PENALTY, 10) || -15,
    abandonPenalty: parseInt(process.env.SCORE_ABANDON_PENALTY, 10) || -25,
    perfectDayBonus: parseInt(process.env.SCORE_PERFECT_DAY_BONUS, 10) || 20,
    deepWorkPer15Min: parseInt(process.env.SCORE_DEEP_WORK_PER_15MIN, 10) || 1,
    githubVerificationPoints: parseInt(process.env.SCORE_GITHUB_VERIFICATION_POINTS, 10) || 15,
  },
});
