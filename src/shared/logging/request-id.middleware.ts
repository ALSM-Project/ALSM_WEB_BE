import { Injectable, NestMiddleware } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { NextFunction, Request, Response } from 'express';

export type RequestWithContext = Request & {
  requestId?: string;
  user?: AuthenticatedUser;
  _startTime?: number;
  _authMs?: number;
};
export interface AuthenticatedUser {
  userId: string;
  email: string;
  isPlatformAdmin: boolean;
  sessionId?: string;
  sessionVersion?: string;
  roles?: string[];
}

@Injectable()
export class RequestIdMiddleware implements NestMiddleware {
  use(req: RequestWithContext, res: Response, next: NextFunction): void {
    req.requestId = req.header('x-request-id') ?? randomUUID();
    req._startTime = performance.now();
    res.setHeader('x-request-id', req.requestId);

    const origWriteHead = res.writeHead.bind(res);
    (res as any).writeHead = (...args: any[]) => {
      if (!res.headersSent && req._startTime !== undefined) {
        const totalMs = Math.max(0, performance.now() - req._startTime);
        const parts: string[] = [];
        if (req._authMs !== undefined) {
          parts.push(`auth;dur=${req._authMs.toFixed(1)}`);
          const appMs = Math.max(0, totalMs - req._authMs);
          parts.push(`app;dur=${appMs.toFixed(1)}`);
        }
        parts.push(`total;dur=${totalMs.toFixed(1)}`);
        try {
          res.setHeader('Server-Timing', parts.join(', '));
        } catch {
          // ignore if headers already sent
        }
      }
      return origWriteHead.apply(res, args as any);
    };

    next();
  }
}
