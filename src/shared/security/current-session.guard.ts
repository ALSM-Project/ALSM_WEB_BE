import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { RequireCurrentSessionService } from '../../modules/auth/application/require-current-session.service';
import { RequestWithContext } from '../logging/request-id.middleware';

@Injectable()
export class CurrentSessionGuard implements CanActivate {
  constructor(private readonly assurance: RequireCurrentSessionService) {}
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<RequestWithContext & { __currentSessionVerified?: boolean }>();
    const actor = request.user;
    if (!actor) throw new UnauthorizedException();
    if (request.__currentSessionVerified) return true;
    await this.assurance.execute(actor.userId, actor.sessionId, actor.sessionVersion);
    return true;
  }
}
