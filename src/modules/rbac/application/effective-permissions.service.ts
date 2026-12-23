import { Inject, Injectable, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { IRbacRepository, RBAC_REPOSITORY } from '../domain/rbac.repository.interface';
import { TemporaryRole, TemporaryRoleDocument } from '../infrastructure/schemas/temporary-role.schema';
import { toValidObjectId } from '../../../shared/utils/object-id.util';

const PERMISSIONS_CACHE_TTL_MS = Number(process.env.GUARD_CACHE_TTL_MS ?? 15_000);
const PERMISSIONS_CACHE_MAX = 2_000;

@Injectable()
export class EffectivePermissionsService {
  private readonly permissionsCache = new Map<string, { expiresAt: number; value: string[] }>();

  constructor(
    @Inject(RBAC_REPOSITORY) private readonly rbacRepo: IRbacRepository,
    @Optional()
    @InjectModel(TemporaryRole.name)
    private readonly tempRoleModel?: Model<TemporaryRoleDocument>,
  ) {}

  async getUserRoles(userId: string, preloadedUser?: any): Promise<string[]> {
    const userObjId = toValidObjectId(userId);
    const [baseRoles, user, activeTempRoles] = await Promise.all([
      this.rbacRepo.findUserRoles(userId),
      preloadedUser !== undefined ? Promise.resolve(preloadedUser) : this.rbacRepo.findUserById(userId),
      this.tempRoleModel
        ? this.tempRoleModel
            .find({
              userId: userObjId,
              status: 'ACTIVE',
              expiresAt: { $gt: new Date() },
            })
            .select('roleId')
            .lean()
            .exec()
            .catch(() => [])
        : Promise.resolve([]),
    ]);

    const roleIds = [...baseRoles];
    if (user?.role && !roleIds.includes(user.role)) {
      roleIds.push(user.role);
    }
    if (user?.isPlatformAdmin && !roleIds.includes('ADMIN')) {
      roleIds.push('ADMIN');
    }

    for (const tr of activeTempRoles as Array<{ roleId?: string }>) {
      if (tr.roleId && !roleIds.includes(tr.roleId)) {
        roleIds.push(tr.roleId);
      }
    }

    return Array.from(new Set(roleIds));
  }

  async getEffectivePermissions(userId: string): Promise<string[]> {
    const hit = this.permissionsCache.get(userId);
    if (hit && hit.expiresAt > Date.now()) return hit.value;
    const value = await this.computeEffectivePermissions(userId);
    if (PERMISSIONS_CACHE_TTL_MS > 0 && process.env.NODE_ENV !== 'test') {
      if (this.permissionsCache.size >= PERMISSIONS_CACHE_MAX) this.permissionsCache.clear();
      this.permissionsCache.set(userId, { expiresAt: Date.now() + PERMISSIONS_CACHE_TTL_MS, value });
    }
    return value;
  }

  private async computeEffectivePermissions(userId: string): Promise<string[]> {
    const user = await this.rbacRepo.findUserById(userId);
    if (user?.isPlatformAdmin) {
      const allPerms = await this.rbacRepo.findPermissions();
      return allPerms.map((p) => p.key);
    }

    const roleIds = await this.getUserRoles(userId, user);
    if (roleIds.length === 0) return [];

    const permissionKeys = await this.rbacRepo.findRolePermissionsByRoleIds(roleIds);
    return Array.from(new Set(permissionKeys));
  }
}
