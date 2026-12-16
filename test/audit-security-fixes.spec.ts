import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Types } from 'mongoose';
import { MenuController } from '../src/modules/menus/presentation/controllers/menu.controller';
import { NavigationController } from '../src/modules/menus/presentation/controllers/navigation.controller';
import { RbacService } from '../src/modules/rbac/application/rbac.service';
import { TemporaryRoleService } from '../src/modules/rbac/application/temporary-role.service';
import { DeliverablesController } from '../src/modules/conversions/presentation/deliverable.controller';
import { DeliverableService } from '../src/modules/conversions/application/deliverable.service';
import { ResourceTransferApprovalService } from '../src/modules/projects/application/resource-transfer-approval.service';
import { OrganizationLegalProfileService } from '../src/modules/organizations/application/organization-legal-profile.service';
import { PaymentService } from '../src/modules/billing/application/payment.service';
import { EnterpriseContractService } from '../src/modules/crm/application/enterprise-contract.service';
import { CrmConversationController } from '../src/modules/crm/presentation/crm-conversation.controller';
import { SupportFeedbackController } from '../src/modules/support-engagement/presentation/support-feedback.controller';
import { SupportAttachmentController } from '../src/modules/support-engagement/presentation/support-attachment.controller';
import { ANY_PERMISSIONS_KEY, PERMISSIONS_KEY } from '../src/shared/security/require-permissions.decorator';

describe('Audit Security & Business Logic Regression Suite', () => {
  const reflector = new Reflector();

  it('requires menu.manage on POST /menus/save, menu.view on suggestions, and strips unauthorized nav simulation params', async () => {
    expect(reflector.get<string[]>(PERMISSIONS_KEY, MenuController.prototype.saveMenuTree)).toEqual([
      'menu.manage',
    ]);
    expect(reflector.get<string[]>(PERMISSIONS_KEY, MenuController.prototype.getSuggestions)).toEqual([
      'menu.view',
    ]);

    const navSvc: any = { getUserNavigation: jest.fn().mockResolvedValue([]) };
    const permsSvc: any = { getEffectivePermissions: jest.fn().mockResolvedValue(['dashboard.view']) };
    const navCtrl = new NavigationController(navSvc, permsSvc);
    await navCtrl.getNavigation({ userId: 'u-1', email: 'u@test.com', isPlatformAdmin: false } as any, undefined, 'HYBRID', 'ADMIN');
    expect(navSvc.getUserNavigation).toHaveBeenCalledWith('u-1', expect.anything(), {}, 'u@test.com');
  });

  it('prevents deleting ADMIN system role even with force=true and protects core admin permissions', async () => {
    const repo: any = {
      findRoleById: jest.fn().mockResolvedValue({ id: 'ADMIN', name: 'Admin', isSystem: true }),
      findValidPermissions: jest.fn().mockResolvedValue(['projects.view']),
    };
    const service = new RbacService(repo);

    await expect(service.deleteRole('ADMIN', 'actor-1', true)).rejects.toThrow(ForbiddenException);
    await expect(service.updateRolePermissions('ADMIN', ['projects.view'], 'actor-1')).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('blocks granting a temporary role to a deactivated (isActive=false) user', async () => {
    const targetId = new Types.ObjectId().toHexString();
    const actorId = new Types.ObjectId().toHexString();
    const service = new TemporaryRoleService(
      { findOne: jest.fn() } as any,
      { findById: jest.fn().mockReturnValue({ exec: async () => ({ _id: targetId, isLocked: false, isActive: false }) }) } as any,
      { findOne: jest.fn().mockReturnValue({ exec: async () => ({ id: 'CONVERSION_STAFF' }) }) } as any,
      { append: jest.fn() } as any,
    );

    await expect(
      service.grantTemporaryRole(actorId, targetId, 'CONVERSION_STAFF', 4, 'Valid justification text'),
    ).rejects.toThrow(BadRequestException);
  });

  it('enforces Deliverable controller guards and APPROVED prerequisite before publish', async () => {
    const deliverableServiceMock: any = { listForOrganization: jest.fn(), createCandidate: jest.fn(), teamLeadReview: jest.fn(), publish: jest.fn() };
    const orgContextMock: any = {
      resolve: jest.fn().mockRejectedValue(new ForbiddenException('No org membership')),
    };
    const effectivePermsMock: any = {
      getUserRoles: jest.fn().mockResolvedValue(['ORGANIZATION_OWNER']),
    };

    const controller = new DeliverablesController(deliverableServiceMock, orgContextMock, effectivePermsMock);
    const customerUser: any = { userId: 'u-1', email: 'cust@org.com', isPlatformAdmin: false };

    await expect(controller.list(customerUser)).rejects.toThrow(ForbiddenException);
    await expect(controller.createCandidate({} as any, customerUser)).rejects.toThrow(ForbiddenException);
    await expect(controller.teamLeadReview('d-1', { decision: 'APPROVED' } as any, customerUser)).rejects.toThrow(
      ForbiddenException,
    );
    await expect(controller.publish('d-1', customerUser)).rejects.toThrow(ForbiddenException);

    const deliverableModel: any = {
      findById: jest.fn().mockReturnValue({
        exec: async () => ({
          _id: new Types.ObjectId(),
          projectId: new Types.ObjectId(),
          organizationId: new Types.ObjectId(),
          status: 'IN_REVIEW',
          save: jest.fn(),
        }),
      }),
    };
    const svc = new DeliverableService(deliverableModel);
    await expect(svc.publish(new Types.ObjectId().toHexString(), customerUser)).rejects.toThrow(
      BadRequestException,
    );
  });

  it('rejects ResourceTransferApproval when target staff is deactivated or project assignee changed', async () => {
    const requestRepo: any = {
      findById: jest.fn().mockResolvedValue({
        id: 'req-1',
        organizationId: 'org-1',
        projectId: 'proj-1',
        currentAssigneeId: 'old-staff',
        targetAssigneeId: 'new-staff',
        status: 'PENDING',
      }),
    };
    const projectsRepo: any = {
      findById: jest.fn().mockResolvedValue({ id: 'proj-1', assignedStaffId: 'someone-else' }),
      findAll: jest.fn().mockResolvedValue([]),
    };
    const rbac: any = {
      getAllUsers: jest.fn().mockResolvedValue([
        { id: 'lead-1', roles: ['TEAM_LEAD'], isPlatformAdmin: false, isLocked: false },
        { id: 'new-staff', roles: ['CONVERSION_STAFF'], isPlatformAdmin: false, isLocked: false, isActive: true },
      ]),
    };
    const svc = new ResourceTransferApprovalService(requestRepo, projectsRepo, { assign: jest.fn() } as any, rbac, { append: jest.fn() } as any);

    await expect(svc.approveRequest('lead-1', 'req-1')).rejects.toThrow(BadRequestException);
  });

  it('blocks cross-organization legal profile access and client-forged verificationStatus', async () => {
    const orgId = new Types.ObjectId().toHexString();
    const memberId = new Types.ObjectId().toHexString();
    const strangerId = new Types.ObjectId().toHexString();
    const orgDoc: any = {
      _id: new Types.ObjectId(orgId),
      name: 'Victim Org',
      members: [{ userId: new Types.ObjectId(memberId), role: 'MEMBER' }],
      save: jest.fn(),
    };
    const svc = new OrganizationLegalProfileService(
      { findById: jest.fn().mockResolvedValue(orgDoc) } as any,
      { getStatus: jest.fn(), lookup: jest.fn() } as any,
      { append: jest.fn() } as any,
    );

    await expect(svc.getLegalProfile(orgId, strangerId, false)).rejects.toThrow(ForbiddenException);
    await expect(
      svc.updateLegalProfile(
        orgId,
        {
          taxId: '0109876543',
          legalCompanyName: 'Victim Org Co',
          registeredAddress: '123 Street, Hanoi',
          legalRepresentative: 'Nguyen Van A',
          representativeTitle: 'Director',
          contactEmail: 'dir@victim.com',
          verificationStatus: 'REPRESENTATIVE_VERIFIED',
        } as any,
        memberId,
        undefined,
        false,
      ),
    ).rejects.toThrow(ForbiddenException);
  });

  it('rejects cross-tenant payment status polling', async () => {
    const paymentService = new PaymentService(
      { findById: jest.fn().mockResolvedValue({ id: 'pay-1', userId: 'owner-1', amountVnd: 100000 }) } as any,
      {} as any,
      {} as any,
      { get: jest.fn() } as any,
      { get: jest.fn() } as any,
    );
    await expect(paymentService.getPaymentStatus('pay-1', 'other-user', false)).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('prevents Casso bank transfer confirmation from reactivating a TERMINATED contract', async () => {
    const contractId = new Types.ObjectId();
    const contractsCol = {
      findOne: jest.fn().mockResolvedValue({
        _id: contractId,
        contractNumber: 'ALSM-CTR-2026-9999',
        status: 'TERMINATED',
        lifecycleStatus: 'TERMINATED',
      }),
    };
    const fakeConnection: any = {
      db: {
        collection: jest.fn((name: string) => (name === 'contracts' ? contractsCol : { findOne: jest.fn() })),
      },
    };
    const svc = new EnterpriseContractService(fakeConnection);
    await expect(svc.confirmBankTransfer(contractId.toHexString(), 100000, 'tx-1')).rejects.toThrow(
      BadRequestException,
    );
  });

  it('prevents ORGANIZATION_OWNER with conversations.view from gaining CRM staff or Feedback admin access', async () => {
    const permsMock: any = {
      getEffectivePermissions: jest.fn().mockResolvedValue(['conversations.view', 'conversations.create']),
    };
    const crmCtrl = new CrmConversationController({} as any, permsMock);
    const hasStaff = await (crmCtrl as any).hasStaffAccess({ userId: 'owner-1', isPlatformAdmin: false });
    expect(hasStaff).toBe(false);

    const feedbackListPerms = reflector.get<string[]>(
      ANY_PERMISSIONS_KEY,
      SupportFeedbackController.prototype.listAllFeedback,
    );
    const feedbackStatusPerms = reflector.get<string[]>(
      ANY_PERMISSIONS_KEY,
      SupportFeedbackController.prototype.updateStatus,
    );
    expect(feedbackListPerms).not.toContain('conversations.view');
    expect(feedbackStatusPerms).not.toContain('conversations.create');

    const attachmentCtrl = new SupportAttachmentController(
      {
        findOne: jest.fn().mockReturnValue({
          lean: async () => ({
            fileId: 'file-1',
            uploadedByUserId: new Types.ObjectId(),
            uploadedByEmail: 'victim@org.com',
            storedName: 'secret.pdf',
          }),
        }),
      } as any,
      permsMock,
    );
    await expect(
      attachmentCtrl.getAttachment('file-1', { userId: 'attacker', email: 'attacker@org.com', isPlatformAdmin: false } as any, {} as any),
    ).rejects.toThrow(ForbiddenException);
  });
});
