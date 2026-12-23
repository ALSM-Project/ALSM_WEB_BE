import {
  Inject,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { SESSION_REPOSITORY, SessionRepository } from '../domain/session.repository';
import { USER_REPOSITORY, UserRepository } from '../../users/domain/user.repository';
import { isAccountAdmitted } from '../domain/account-admission';


const GUARD_CACHE_TTL_MS = Number(process.env.GUARD_CACHE_TTL_MS ?? 15_000);
const GUARD_CACHE_MAX = 5_000;

/** Ordinary live-session prerequisite only; NOT command MFA or support-session admission. */
@Injectable()
export class RequireCurrentSessionService {
  /** Short-lived cache of successful checks; failures are never cached. */
  private readonly verified = new Map<string, number>();

  constructor(
    @Inject(SESSION_REPOSITORY) private readonly sessions: SessionRepository,
    @Inject(USER_REPOSITORY) private readonly users: UserRepository,
  ) {}
  async execute(
    userId: string,
    sessionId?: string,
    version?: string,
    passwordRemediation = false,
  ): Promise<void> {
    const denied = () =>
      new UnauthorizedException({
        code: 'CURRENT_SESSION_REQUIRED',
        message: 'A current active session for this account is required',
      });
    if (
      typeof userId !== 'string' ||
      !/^[a-f0-9]{24}$/.test(userId) ||
      typeof sessionId !== 'string' ||
      !/^[a-f0-9]{24}$/.test(sessionId) ||
      typeof version !== 'string' ||
      !version ||
      version.length > 200
    )
      throw denied();
    const cacheKey = `${userId}|${sessionId}|${version}|${passwordRemediation}`;
    const cachedUntil = this.verified.get(cacheKey);
    if (cachedUntil && cachedUntil > Date.now()) return;
    try {
      const account = await this.users.findById(userId);
      if (
        !account ||
        account.id !== userId ||
        !isAccountAdmitted(account) ||
        (account.mustChangePassword && !passwordRemediation)
      )
        throw denied();
      const activeSessions = await this.sessions.findActiveByUserId(userId);
      const matching = activeSessions.find((session) => session.id === sessionId);
      if (
        !matching ||
        matching.userId !== userId ||
        matching.accessVersion !== version ||
        matching.revokedAt ||
        !Number.isFinite(matching.expiresAt.getTime()) ||
        matching.expiresAt.getTime() <= Date.now()
      )
        throw denied();
      // Re-verify authoritative account state after session lookup so lock/deactivation changes
      // occurring concurrently during findActiveByUserId are never admitted.
      const latestAccount = await this.users.findById(userId);
      if (
        !latestAccount ||
        latestAccount.id !== userId ||
        !isAccountAdmitted(latestAccount) ||
        (latestAccount.mustChangePassword && !passwordRemediation)
      )
        throw denied();
      if (GUARD_CACHE_TTL_MS > 0 && process.env.NODE_ENV !== 'test') {
        if (this.verified.size >= GUARD_CACHE_MAX) this.verified.clear();
        this.verified.set(cacheKey, Date.now() + GUARD_CACHE_TTL_MS);
      }
    } catch (error) {
      this.verified.delete(cacheKey);
      if (error instanceof UnauthorizedException) throw error;
      throw new ServiceUnavailableException({
        code: 'SESSION_ASSURANCE_UNAVAILABLE',
        message: 'Session state could not be verified',
      });
    }
  }
}
