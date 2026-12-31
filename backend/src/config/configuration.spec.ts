import { validateEnvironment } from './configuration';

describe('Configuration Validation (Secrets Management)', () => {
  const validEnv = {
    JWT_SECRET: 'valid_jwt_secret_123456',
    JWT_REFRESH_SECRET: 'valid_refresh_secret_123456',
    ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  };

  it('should accept valid secrets configuration', () => {
    expect(validateEnvironment(validEnv)).toEqual(validEnv);
  });

  it('should fail fast when JWT_SECRET is missing or too short', () => {
    expect(() => validateEnvironment({ ...validEnv, JWT_SECRET: '' })).toThrow(/JWT_SECRET/);
    expect(() => validateEnvironment({ ...validEnv, JWT_SECRET: undefined })).toThrow(/JWT_SECRET/);
  });

  it('should fail fast when JWT_REFRESH_SECRET is missing or too short', () => {
    expect(() => validateEnvironment({ ...validEnv, JWT_REFRESH_SECRET: '' })).toThrow(
      /JWT_REFRESH_SECRET/,
    );
  });

  it('should fail fast when ENCRYPTION_KEY is missing, wrong length, or non-hex', () => {
    expect(() => validateEnvironment({ ...validEnv, ENCRYPTION_KEY: '' })).toThrow(
      /ENCRYPTION_KEY/,
    );
    expect(() => validateEnvironment({ ...validEnv, ENCRYPTION_KEY: 'abcd' })).toThrow(
      /ENCRYPTION_KEY/,
    );
    expect(() => validateEnvironment({ ...validEnv, ENCRYPTION_KEY: 'g'.repeat(64) })).toThrow(
      /ENCRYPTION_KEY/,
    );
  });
});
