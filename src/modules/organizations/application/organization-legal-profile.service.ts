import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Organization, OrganizationDocument } from '../infrastructure/organization.schema';
import {
  ITaxLookupProvider,
  TAX_LOOKUP_PROVIDER,
  TaxLookupResult,
  TaxLookupStatus,
} from '../domain/tax-lookup-provider.port';
import { UpdateOrganizationLegalProfileDto } from '../presentation/dto/organization-legal-profile.dto';
import { AUDIT_REPOSITORY, AuditRepository } from '../../audit/domain/audit.repository';

@Injectable()
export class OrganizationLegalProfileService {
  private readonly logger = new Logger(OrganizationLegalProfileService.name);

  constructor(
    @InjectModel(Organization.name)
    private readonly orgModel: Model<OrganizationDocument>,
    @Inject(TAX_LOOKUP_PROVIDER)
    private readonly taxLookupProvider: ITaxLookupProvider,
    @Inject(AUDIT_REPOSITORY)
    private readonly auditRepo: AuditRepository,
  ) {}

  getTaxLookupStatus(): TaxLookupStatus {
    return this.taxLookupProvider.getStatus();
  }

  async lookupTaxId(taxId: string): Promise<TaxLookupResult> {
    return this.taxLookupProvider.lookup(taxId);
  }

  private async resolveOrganization(
    orgId: string,
    userId?: string,
    isPlatformAdmin = false,
    requireAdminRole = false,
  ): Promise<OrganizationDocument> {
    let resolvedOrg: OrganizationDocument | null = null;

    if (orgId && orgId !== 'current' && orgId !== 'me' && Types.ObjectId.isValid(orgId)) {
      resolvedOrg = await this.orgModel.findById(orgId);
      if (!resolvedOrg) {
        throw new NotFoundException(`Organization not found: ${orgId}`);
      }
    } else if (userId) {
      const userObjId = Types.ObjectId.isValid(userId) ? new Types.ObjectId(userId) : null;
      resolvedOrg = await this.orgModel.findOne({
        $or: [
          ...(userObjId ? [{ 'members.userId': userObjId }] : []),
          { 'members.userId': userId },
        ],
      });
      if (!resolvedOrg) {
        resolvedOrg = await this.orgModel.create({
          name: 'My Organization',
          type: 'SELF_SERVICE',
          members: [{ userId: userObjId || userId, role: 'OWNER' }],
        });
      }
    }

    if (!resolvedOrg) {
      throw new NotFoundException(`Organization not found: ${orgId}`);
    }

    if (
      userId &&
      !isPlatformAdmin &&
      Array.isArray(resolvedOrg.members) &&
      resolvedOrg.members.length > 0
    ) {
      const membership = resolvedOrg.members.find((m) => m.userId?.toString() === userId);
      if (!membership) {
        throw new ForbiddenException('You do not belong to this organization');
      }
      if (
        requireAdminRole &&
        !['OWNER', 'ADMIN'].includes(String(membership.role || '').toUpperCase())
      ) {
        throw new ForbiddenException('Only Organization Owner or Admin can update company legal profile');
      }
    }

    return resolvedOrg;
  }

  async getLegalProfile(organizationId: string, userId?: string, isPlatformAdmin = false) {
    const org = await this.resolveOrganization(organizationId, userId, isPlatformAdmin, false);

    return {
      organizationId: org._id.toString(),
      organizationName: org.name,
      legalProfile: org.legalProfile || {
        taxId: '',
        legalCompanyName: org.name,
        registeredAddress: '',
        legalRepresentative: '',
        representativeTitle: '',
        contactEmail: (org as any).contactEmail || '',
        companyStatus: 'ACTIVE',
        dataSource: 'MANUAL_ENTRY',
        verificationStatus: 'UNVERIFIED',
      },
    };
  }

  async updateLegalProfile(
    organizationId: string,
    dto: UpdateOrganizationLegalProfileDto,
    actorUserId?: string,
    ipAddress?: string,
    isPlatformAdmin = false,
  ) {
    this.validateLegalProfileInput(dto);

    const org = await this.resolveOrganization(organizationId, actorUserId, isPlatformAdmin, true);

    const verificationStatus =
      dto.dataSource === 'VERIFIED_BUSINESS_REGISTRY_API'
        ? 'TAX_VERIFIED'
        : isPlatformAdmin && dto.verificationStatus
          ? dto.verificationStatus
          : 'UNVERIFIED';

    const updatedLegalProfile = {
      taxId: dto.taxId.trim(),
      legalCompanyName: dto.legalCompanyName.trim(),
      registeredAddress: dto.registeredAddress.trim(),
      businessRegistrationNumber: dto.businessRegistrationNumber?.trim() || dto.taxId.trim(),
      legalRepresentative: dto.legalRepresentative.trim(),
      representativeTitle: dto.representativeTitle.trim(),
      contactEmail: dto.contactEmail.trim().toLowerCase(),
      contactPhone: dto.contactPhone?.trim(),
      companyStatus: dto.companyStatus?.trim() || 'ACTIVE',
      dataSource: dto.dataSource?.trim() || 'MANUAL_ENTRY',
      lookupTimestamp: dto.lookupTimestamp || (dto.dataSource ? new Date() : undefined),
      verificationStatus,
      verifiedAt: verificationStatus !== 'UNVERIFIED' ? new Date() : undefined,
      notes: dto.notes?.trim(),
    };

    org.legalProfile = updatedLegalProfile as any;
    await org.save();

    // Keep linked CRM leads in sync with the customer's latest legal profile
    try {
      const leadsCol = this.orgModel.db?.collection('leads');
      if (leadsCol && typeof leadsCol.updateMany === 'function') {
        const orgIds = [org._id, org._id.toString()];
        await leadsCol.updateMany(
          { $or: [{ convertedOrganizationId: { $in: orgIds } }, { organizationId: { $in: orgIds } }] },
          {
            $set: {
              company: updatedLegalProfile.legalCompanyName,
              companyName: updatedLegalProfile.legalCompanyName,
              taxId: updatedLegalProfile.taxId,
              address: updatedLegalProfile.registeredAddress,
              representativeName: updatedLegalProfile.legalRepresentative,
              representativeTitle: updatedLegalProfile.representativeTitle,
              signatoryEmail: updatedLegalProfile.contactEmail,
              ...(updatedLegalProfile.contactPhone ? { phone: updatedLegalProfile.contactPhone } : {}),
            },
          },
        );
      }
    } catch (syncErr: any) {
      this.logger.warn(`Failed to sync organization legal profile to CRM leads: ${syncErr?.message}`);
    }

    // Audit log
    try {
      await this.auditRepo.append({
        action: 'ORGANIZATION_LEGAL_PROFILE_UPDATED',
        resourceType: 'Organization',
        resourceId: org._id.toString(),
        organizationId: org._id.toString(),
        actorUserId,
        metadata: {
          organizationName: org.name,
          legalCompanyName: updatedLegalProfile.legalCompanyName,
          taxId: updatedLegalProfile.taxId,
          legalRepresentative: updatedLegalProfile.legalRepresentative,
          verificationStatus,
          dataSource: updatedLegalProfile.dataSource,
          ...(ipAddress ? { ipAddress } : {}),
        },
      });
    } catch (auditErr: any) {
      this.logger.warn(`Failed to log audit for organization legal profile: ${auditErr?.message}`);
    }

    return {
      organizationId: org._id.toString(),
      organizationName: org.name,
      legalProfile: org.legalProfile,
    };
  }

  private validateLegalProfileInput(dto: UpdateOrganizationLegalProfileDto): void {
    const cleanTax = dto.taxId.replace(/[\s-]/g, '');
    if (!/^[0-9]{10}([0-9]{3})?$/.test(cleanTax)) {
      throw new BadRequestException(
        'Invalid Tax Identification Number format. Standard Vietnam enterprise Tax ID is 10 or 13 digits.',
      );
    }

    if (!dto.legalCompanyName || dto.legalCompanyName.trim().length < 3) {
      throw new BadRequestException('Legal Company Name must be at least 3 characters.');
    }

    if (!dto.registeredAddress || dto.registeredAddress.trim().length < 3) {
      throw new BadRequestException('Registered headquarters address is required.');
    }

    const rep = dto.legalRepresentative.trim().toLowerCase();
    if (
      /^[a-z0-9_-]{3,24}$/.test(rep) &&
      (/[0-9]/.test(rep) || !rep.includes(' '))
    ) {
      throw new BadRequestException(
        'Legal representative name must be a full personal name, not an account handle or login username.',
      );
    }
  }
}
