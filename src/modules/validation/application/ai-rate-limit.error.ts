import { HttpException, HttpStatus } from '@nestjs/common';

export class AiRateLimitExceededError extends HttpException {
  readonly code = 'AI_RATE_LIMIT_EXCEEDED';

  constructor(maxPerMinute: number, readonly retryAt: number, shared = false) {
    super(
      {
        code: 'AI_RATE_LIMIT_EXCEEDED',
        message: shared ? 'Waiting for AI capacity' : `Organization AI request rate limit exceeded (${maxPerMinute} requests/min)`,
        retryAt,
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}
