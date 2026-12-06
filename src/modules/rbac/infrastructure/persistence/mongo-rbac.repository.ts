import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Role, RoleDocument } from '../schemas/role.schema';
import { Permission, PermissionDocument } from '../schemas/permission.schema';
import { RolePermission, RolePermissionDocument } from '../schemas/role-permission.schema';
import { UserRole, UserRoleDocument } from '../schemas/user-role.schema';
import { User, UserDocument } from '../../../users/infrastructure/user.schema';
import {
  IRbacRepository,
  IRole,
  IPermission,
  IRbacUser,
} from '../../domain/rbac.repository.interface';

interface TimestampsDoc {
  createdAt?: Date;
  updatedAt?: Date;
}

@Injectable()
export class MongoRbacRepository implements IRbacRepository {
  constructor(
    @InjectModel(Role.name) private readonly roleModel: Model<RoleDocument>,
    @InjectModel(Permission.name) private readonly permissionModel: Model<PermissionDocument>,
    @InjectModel(RolePermission.name)
    private readonly rolePermissionModel: Model<RolePermissionDocument>,
    @InjectModel(UserRole.name) private readonly userRoleModel: Model<UserRoleDocument>,
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
  ) {}

  async findRoles(): Promise<IRole[]> {
    const docs = await this.roleModel.find().exec();
    return docs.map((d) => {
      const ts = d as unknown as TimestampsDoc;
      return {
        id: d.id,
        name: d.name,
        description: d.description,
        isSystem: d.isSystem,
        createdAt: ts.createdAt,
        updatedAt: ts.updatedAt,
      };
    });
  }

  async findRoleById(id: string): Promise<IRole | null> {
    const normalized = id.trim().toUpperCase().replace(/\s+/g, '_');
    const d = await this.roleModel.findOne({
      $or: [{ id }, { id: normalized }],
    }).exec();
    if (!d) return null;
    const ts = d as unknown as TimestampsDoc;
    return {
      id: d.id,
      name: d.name,
      description: d.description,
      isSystem: d.isSystem,
      createdAt: ts.createdAt,
      updatedAt: ts.updatedAt,
    };
  }

  async createRole(data: {
    id: string;
    name: string;
    description: string;
    isSystem: boolean;
  }): Promise<IRole> {
    await this.roleModel.init();
    const created = new this.roleModel(data);
    const saved = await created.save();
    const ts = saved as unknown as TimestampsDoc;
    return {
      id: saved.id,
      name: saved.name,
      description: saved.description,
      isSystem: saved.isSystem,
      createdAt: ts.createdAt,
      updatedAt: ts.updatedAt,
    };
  }

  async ensureRolePermissions(roleId: string, keys: string[]): Promise<void> {
    await this.rolePermissionModel.init();
    for (const permissionKey of new Set(keys)) {
      const filter = { roleId, permissionKey };
      try {
        await this.rolePermissionModel
          .updateOne(filter, { $setOnInsert: filter }, { upsert: true })
          .exec();
      } catch (error) {
        if (
          (error as { code?: number }).code !== 11000 ||
          !(await this.rolePermissionModel.exists(filter))
        )
          throw error;
      }
    }
  }

  async updateRole(
    id: string,
    data: { name?: string; description?: string },
  ): Promise<IRole | null> {
    const role = await this.roleModel.findOne({ id }).exec();
    if (!role) return null;
    if (data.name !== undefined) role.name = data.name;
    if (data.description !== undefined) role.description = data.description;
    const saved = await role.save();
    const ts = saved as unknown as TimestampsDoc;
    return {
      id: saved.id,
      name: saved.name,
      description: saved.description,
      isSystem: saved.isSystem,
      createdAt: ts.createdAt,
      updatedAt: ts.updatedAt,
    };
  }

  async deleteRole(id: string): Promise<void> {
    await this.roleModel.deleteOne({ id }).exec();
  }

  async countUsersWithRole(roleId: string): Promise<number> {
    return this.userRoleModel.countDocuments({ roleId }).exec();
  }

  async deleteRolePermissionsByRoleId(roleId: string): Promise<void> {
    await this.rolePermissionModel.deleteMany({ roleId }).exec();
  }

  async deleteUserRolesByRoleId(roleId: string): Promise<void> {
    await this.userRoleModel.deleteMany({ roleId }).exec();
  }

  async findPermissions(): Promise<IPermission[]> {
    const docs = await this.permissionModel.find().exec();
    return docs.map((d) => {
      const ts = d as unknown as TimestampsDoc;
      return {
        key: d.key,
        label: d.label,
        group: d.group,
        description: d.description,
        createdAt: ts.createdAt,
        updatedAt: ts.updatedAt,
      };
    });
  }

  async findPermissionByKey(key: string): Promise<IPermission | null> {
    const d = await this.permissionModel.findOne({ key }).exec();
    if (!d) return null;
    const ts = d as unknown as TimestampsDoc;
    return {
      key: d.key,
      label: d.label,
      group: d.group,
      description: d.description,
      createdAt: ts.createdAt,
      updatedAt: ts.updatedAt,
    };
  }

  async createPermission(data: {
    key: string;
    label: string;
    group: string;
    description: string;
  }): Promise<IPermission> {
    await this.permissionModel.init();
    const created = new this.permissionModel(data);
    const saved = await created.save();
    const ts = saved as unknown as TimestampsDoc;
    return {
      key: saved.key,
      label: saved.label,
      group: saved.group,
      description: saved.description,
      createdAt: ts.createdAt,
      updatedAt: ts.updatedAt,
    };
  }

  async updatePermission(
    key: string,
    data: { label?: string; group?: string; description?: string },
  ): Promise<IPermission | null> {
    const perm = await this.permissionModel.findOne({ key }).exec();
    if (!perm) return null;
    if (data.label !== undefined) perm.label = data.label;
    if (data.group !== undefined) perm.group = data.group;
    if (data.description !== undefined) perm.description = data.description;
    const saved = await perm.save();
    const ts = saved as unknown as TimestampsDoc;
    return {
      key: saved.key,
      label: saved.label,
      group: saved.group,
      description: saved.description,
      createdAt: ts.createdAt,
      updatedAt: ts.updatedAt,
    };
  }

  async deletePermission(key: string): Promise<void> {
    await this.permissionModel.deleteOne({ key }).exec();
  }

  async deleteRolePermissionsByPermissionKey(permissionKey: string): Promise<void> {
    await this.rolePermissionModel.deleteMany({ permissionKey }).exec();
  }

  async findRolePermissions(roleId: string): Promise<string[]> {
    const rps = await this.rolePermissionModel.find({ roleId }).exec();
    return rps.map((rp) => rp.permissionKey);
  }

  async findRolePermissionsByRoleIds(roleIds: string[]): Promise<string[]> {
    const rps = await this.rolePermissionModel
      .find({ roleId: { $in: roleIds } })
      .select('permissionKey')
      .exec();
    return rps.map((rp) => rp.permissionKey);
  }

  async findAllRolePermissions(): Promise<Array<{ roleId: string; permissionKey: string }>> {
    const rps = await this.rolePermissionModel.find().exec();
    return rps.map((rp) => ({ roleId: rp.roleId, permissionKey: rp.permissionKey }));
  }

  async updateRolePermissions(roleId: string, permissionKeys: string[]): Promise<string[]> {
    await this.rolePermissionModel.deleteMany({ roleId }).exec();
    if (permissionKeys.length > 0) {
      const docs = permissionKeys.map((key) => ({ roleId, permissionKey: key }));
      await this.rolePermissionModel.insertMany(docs);
    }
    return permissionKeys;
  }

  async findUserRoles(userId: string): Promise<string[]> {
    const urs = await this.userRoleModel.find({ userId }).select('roleId').exec();
    return urs.map((ur) => ur.roleId);
  }

  async findAllUserRoles(): Promise<Array<{ userId: string; roleId: string }>> {
    const urs = await this.userRoleModel.find().exec();
    return urs.map((ur) => ({ userId: ur.userId, roleId: ur.roleId }));
  }

  async updateUserRoles(userId: string, roleIds: string[]): Promise<string[]> {
    await this.userRoleModel.deleteMany({ userId }).exec();
    if (roleIds.length > 0) {
      const docs = roleIds.map((roleId) => ({ userId, roleId }));
      await this.userRoleModel.insertMany(docs);
    }
    // Synchronize denormalized user.role / user.roles so revoked roles do not persist via legacy User.role fallback.
    if (Types.ObjectId.isValid(userId)) {
      if (roleIds.length > 0) {
        await this.userModel
          .updateOne({ _id: new Types.ObjectId(userId) }, { $set: { roles: roleIds, role: roleIds[0] } })
          .exec();
      } else {
        await this.userModel
          .updateOne({ _id: new Types.ObjectId(userId) }, { $set: { roles: [] }, $unset: { role: 1 } })
          .exec();
      }
    }
    return roleIds;
  }

  async findUserById(userId: string): Promise<IRbacUser | null> {
    const u = await this.userModel.findById(userId).exec();
    if (!u) return null;
    return {
      id: u.id || u._id.toString(),
      email: u.email,
      fullName: u.fullName,
      isPlatformAdmin: u.isPlatformAdmin,
      isActive: u.isActive,
      isLocked: u.isLocked ?? false,
      lockReason: u.lockReason,
      lockDuration: u.lockDuration,
      role: (u as any).role,
      roles: (u as any).roles || [],
    };
  }

  async findAllUsers(): Promise<IRbacUser[]> {
    const users = await this.userModel
      .find()
      .select('email fullName isPlatformAdmin isActive isLocked lockReason lockDuration role roles')
      .exec();
    return users.map((u) => ({
      id: u.id || u._id.toString(),
      email: u.email,
      fullName: u.fullName,
      isPlatformAdmin: u.isPlatformAdmin,
      isActive: u.isActive,
      isLocked: u.isLocked ?? false,
    }));
  }

  async findValidPermissions(keys: string[]): Promise<string[]> {
    const docs = await this.permissionModel
      .find({ key: { $in: keys } })
      .select('key')
      .exec();
    return docs.map((d) => d.key);
  }

  async findValidRoles(ids: string[]): Promise<string[]> {
    const upperIds = ids.map((i) => i.trim().toUpperCase().replace(/\s+/g, '_'));
    const allCandidates = Array.from(new Set([...ids, ...upperIds]));
    const docs = await this.roleModel
      .find({ id: { $in: allCandidates } })
      .select('id')
      .exec();
    return docs.map((d) => d.id);
  }
}
