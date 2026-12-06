import { BadRequestException, ForbiddenException, Inject, Injectable, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { createHash } from 'crypto';
import * as bcrypt from 'bcrypt';
import { Model, Types } from 'mongoose';
import { USER_REPOSITORY, UserRepository } from '../../users/domain/user.repository';
import {
  PASSWORD_RESET_REPOSITORY,
  PasswordResetRepository,
} from '../domain/password-reset.repository';
import { UserSession, UserSessionDocument } from '../infrastructure/user-session.schema';

@Injectable()
export class ResetPasswordService {
  constructor(
    @Inject(USER_REPOSITORY) private readonly users: UserRepository,
    @Inject(PASSWORD_RESET_REPOSITORY)
    private readonly passwordResets: PasswordResetRepository,
    @Optional()
    @InjectModel(UserSession.name)
    private readonly sessionModel?: Model<UserSessionDocument>,
  ) {}

  async execute(token: string, newPassword: string): Promise<void> {
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const reset = await this.passwordResets.findActive(tokenHash);

    if (!reset) {
      throw new BadRequestException({
        code: 'INVALID_RESET_TOKEN',
        message: 'The reset link is invalid or has expired',
      });
    }

    if (typeof this.users.findById === 'function') {
      const user = await this.users.findById(reset.userId);
      if (user?.isLocked) {
        throw new ForbiddenException({
          code: 'ACCOUNT_LOCKED',
          message: 'Locked accounts cannot reset their password',
        });
      }
      if (user && user.isActive === false) {
        throw new ForbiddenException({
          code: 'ACCOUNT_DISABLED',
          message: 'Deactivated accounts cannot reset their password',
        });
      }
    }

    await this.users.updatePassword(reset.userId, await bcrypt.hash(newPassword, 12));
    // A password setup link sent to a newly invited account also proves
    // ownership of the email address, so activation can complete at setup.
    await this.users.markEmailVerified(reset.userId);
    if (typeof this.users.clearMustChangePassword === 'function') {
      await this.users.clearMustChangePassword(reset.userId);
    }
    await this.passwordResets.consume(reset.id);
    if (this.sessionModel && Types.ObjectId.isValid(reset.userId)) {
      await this.sessionModel
        .updateMany(
          { userId: new Types.ObjectId(reset.userId), revokedAt: { $exists: false } },
          { $set: { revokedAt: new Date() } },
        )
        .exec();
    }
  }
}
