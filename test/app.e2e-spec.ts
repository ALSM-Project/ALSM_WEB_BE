import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { getConnectionToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const request = require('supertest');
import { createCorsOptions } from '../src/config/cors-policy';
import { HealthController } from '../src/modules/health/health.controller';
import { ApiExceptionFilter } from '../src/shared/errors/api-exception.filter';

const mockRedisPing = jest.fn().mockResolvedValue('PONG');
const mockRedisConnect = jest.fn().mockResolvedValue(undefined);
const mockRedisDisconnect = jest.fn();

jest.mock('ioredis', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({
    connect: mockRedisConnect,
    ping: mockRedisPing,
    disconnect: mockRedisDisconnect,
  })),
}));

describe('ALSM Backend HTTP E2E Smoke Suite', () => {
  let app: INestApplication;
  const mockMongoConnection = { readyState: 1 };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [HealthController],
      providers: [
        { provide: getConnectionToken(), useValue: mockMongoConnection },
        {
          provide: ConfigService,
          useValue: {
            getOrThrow: (key: string) => {
              if (key === 'REDIS_HOST') return '127.0.0.1';
              if (key === 'REDIS_PORT') return 6379;
              throw new Error(`Unexpected config key: ${key}`);
            },
            get: (key: string) => {
              if (key === 'APP_ENV') return 'staging';
              if (key === 'REDIS_PASSWORD') return '';
              return undefined;
            },
          },
        },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    app.enableCors(createCorsOptions('https://staging.alsm.local,https://staff-staging.alsm.local'));
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new ApiExceptionFilter());
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    mockMongoConnection.readyState = 1;
    mockRedisConnect.mockResolvedValue(undefined);
    mockRedisPing.mockResolvedValue('PONG');
  });

  it('GET /api/v1/health/live returns 200 ok', async () => {
    const res = await request(app.getHttpServer()).get('/api/v1/health/live').expect(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('GET /api/v1/health returns 200 ok when MongoDB and Redis are up', async () => {
    const res = await request(app.getHttpServer()).get('/api/v1/health').expect(200);
    expect(res.body).toEqual({
      status: 'ok',
      environment: 'staging',
      services: { mongodb: 'up', redis: 'up' },
    });
  });

  it('GET /api/v1/health/ready returns 503 when Redis is down on staging', async () => {
    mockRedisPing.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const res = await request(app.getHttpServer()).get('/api/v1/health/ready').expect(503);
    expect(res.body.code).toBe('DEPENDENCY_UNAVAILABLE');
  });

  it('CORS allows configured staging origin and rejects unknown origin', async () => {
    const allowed = await request(app.getHttpServer())
      .get('/api/v1/health/live')
      .set('Origin', 'https://staging.alsm.local')
      .expect(200);
    expect(allowed.headers['access-control-allow-origin']).toBe('https://staging.alsm.local');

    const denied = await request(app.getHttpServer())
      .get('/api/v1/health/live')
      .set('Origin', 'https://evil.example.com');
    expect(denied.headers['access-control-allow-origin']).toBeUndefined();
  });
});
