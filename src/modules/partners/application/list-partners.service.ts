import { Inject, Injectable, Optional } from '@nestjs/common';
import { ConversionProjectAccessService } from '../../conversions/application/conversion-project-access.service';
import {
  ORGANIZATION_REPOSITORY,
  OrganizationRepository,
} from '../../organizations/domain/organization.repository';
import {
  PARTNER_REPOSITORY,
  PartnerListFilter,
  PartnerRecord,
  PartnerRepository,
} from '../domain/partner.types';

const norm = (value?: string) => (value ?? '').trim().toLowerCase();

@Injectable()
export class ListPartnersService {
  constructor(
    @Inject(PARTNER_REPOSITORY) private readonly partners: PartnerRepository,
    @Optional() private readonly staffScope?: ConversionProjectAccessService,
    @Optional() @Inject(ORGANIZATION_REPOSITORY) private readonly organizations?: OrganizationRepository,
  ) {}

  /**
   * Newest partners first, optionally filtered by status and a free-text search.
   * When `actor` is a Conversion Staff member the result is limited to the partners that own a
   * project assigned to them.
   */
  async execute(
    filter: PartnerListFilter = {},
    actor?: { userId?: string; isPlatformAdmin?: boolean },
  ): Promise<PartnerRecord[]> {
    const all = await this.partners.list(filter);
    if (!actor?.userId || actor.isPlatformAdmin || !this.staffScope) return all;

    const assigned = await this.staffScope.listAssignedProjectsIfStaffScoped(actor.userId);
    if (!assigned) return all;

    const orgIds = new Set(assigned.map((project) => project.organizationId).filter(Boolean));
    const orgNames = new Set<string>();
    if (this.organizations) {
      const orgs = await Promise.all(
        [...orgIds].map((id) => this.organizations!.findById(id).catch(() => null)),
      );
      orgs.forEach((org) => org?.name && orgNames.add(norm(org.name)));
    }
    return all.filter((partner) => orgIds.has(partner.id) || orgNames.has(norm(partner.name)));
  }
}
