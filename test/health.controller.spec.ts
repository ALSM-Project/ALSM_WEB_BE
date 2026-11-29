const mockPing = jest.fn().mockResolvedValue('PONG');
const mockConnect = jest.fn().mockResolvedValue(undefined);
const mockDisconnect = jest.fn();

jest.mock('ioredis', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({
    connect: mockConnect,
    ping: mockPing,
    disconnect: mockDisconnect,
  })),
}));

import { ServiceUnavailableException } from '@nestjs/common';
import { HealthController } from '../src/modules/health/health.controller';

describe('HealthController', () => {
  beforeEach(() => {
    mockConnect.mockResolvedValue(undefined);
    mockPing.mockResolvedValue('PONG');
  });

  it('reports liveness as ok', () => {
    const controller = new HealthController(
      { readyState: 0 } as never,
      { getOrThrow: jest.fn(), get: jest.fn() } as never,
    );
    expect(controller.live()).toEqual({ status: 'ok' });
  });

  it('reports MongoDB and Redis as up when both probes succeed', async () => {
    const controller = new HealthController(
      { readyState: 1 } as never,
      { getOrThrow: jest.fn(), get: jest.fn().mockReturnValue('staging') } as never,
    );
    await expect(controller.health()).resolves.toEqual({
      status: 'ok',
      environment: 'staging',
      services: { mongodb: 'up', redis: 'up' },
    });
  });

  it('throws ServiceUnavailableException when MongoDB is down', async () => {
    const controller = new HealthController(
      { readyState: 0 } as never,
      { getOrThrow: jest.fn(), get: jest.fn().mockReturnValue('staging') } as never,
    );
    await expect(controller.ready()).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('throws ServiceUnavailableException on staging when Redis is down', async () => {
    mockPing.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const controller = new HealthController(
      { readyState: 1 } as never,
      { getOrThrow: jest.fn(), get: jest.fn().mockReturnValue('staging') } as never,
    );
    await expect(controller.health()).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
