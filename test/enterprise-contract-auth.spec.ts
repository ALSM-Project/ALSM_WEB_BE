import { ForbiddenException, INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const request = require('supertest');
import { Types } from 'mongoose';
import { EnterpriseContractController } from '../src/modules/crm/presentation/enterprise-contract.controller';
import { EnterpriseContractService } from '../src/modules/crm/application/enterprise-contract.service';
import { EnterpriseContractPdfService } from '../src/modules/crm/application/enterprise-contract-pdf.service';
import { JwtAuthGuard } from '../src/shared/security/jwt-auth.guard';

describe('EnterpriseContractController & Service Authorization Regression', () => {
  describe('HTTP Guard & Authenticated Actor Propagation', () => {
    let app: INestApplication;
    const mockContractService = {
      getContractInvoice: jest.fn(),
      signContract: jest.fn(),
    };
    const mockPdfService = {};

    beforeAll(async () => {
      const moduleRef = await Test.createTestingModule({
        controllers: [EnterpriseContractController],
        providers: [
          { provide: EnterpriseContractService, useValue: mockContractService },
          { provide: EnterpriseContractPdfService, useValue: mockPdfService },
        ],
      })
        .overrideGuard(JwtAuthGuard)
        .useValue({
          canActivate: (context: any) => {
            const req = context.switchToHttp().getRequest();
            const authHeader = req.headers.authorization;
            if (!authHeader || !authHeader.startsWith('Bearer ')) {
              throw new UnauthorizedException('Access token is required');
            }
            req.user = {
              userId: '507f1f77bcf86cd799439011',
              email: 'owner@enterprise.com',
              isPlatformAdmin: false,
              roles: ['CUSTOMER'],
            };
            return true;
          },
        })
        .compile();

      app = moduleRef.createNestApplication();
      await app.init();
    });

    afterAll(async () => {
      await app.close();
    });

    beforeEach(() => {
      jest.clearAllMocks();
    });

    it('rejects unauthenticated GET :id/invoice, POST :id/customer-sign, and POST :id/sign with 401', async () => {
      const contractId = new Types.ObjectId().toHexString();

      await request(app.getHttpServer())
        .get(`/enterprise-contracts/${contractId}/invoice`)
        .expect(401);

      await request(app.getHttpServer())
        .post(`/enterprise-contracts/${contractId}/customer-sign`)
        .send({ signerName: 'Hacker' })
        .expect(401);

      await request(app.getHttpServer())
        .post(`/enterprise-contracts/${contractId}/sign`)
        .send({
          signerRole: 'ALSM_PROVIDER',
          signerName: 'Hacker',
          signerTitle: 'CEO',
          signerEmail: 'hacker@evil.com',
        })
        .expect(401);

      expect(mockContractService.getContractInvoice).not.toHaveBeenCalled();
      expect(mockContractService.signContract).not.toHaveBeenCalled();
    });

    it('forwards authenticated user context to getContractInvoice and signContract', async () => {
      const contractId = new Types.ObjectId().toHexString();
      mockContractService.getContractInvoice.mockResolvedValueOnce({ invoice: { invoiceNumber: 'INV-1' } });
      mockContractService.signContract.mockResolvedValueOnce({ id: contractId, status: 'SIGNED' });

      await request(app.getHttpServer())
        .get(`/enterprise-contracts/${contractId}/invoice`)
        .set('Authorization', 'Bearer valid-token')
        .expect(200);

      expect(mockContractService.getContractInvoice).toHaveBeenCalledWith(contractId, {
        userId: '507f1f77bcf86cd799439011',
        email: 'owner@enterprise.com',
        isPlatformAdmin: false,
        roles: ['CUSTOMER'],
      });

      await request(app.getHttpServer())
        .post(`/enterprise-contracts/${contractId}/customer-sign`)
        .set('Authorization', 'Bearer valid-token')
        .send({ signerName: 'Nguyen Van A', signerTitle: 'Director' })
        .expect(201);

      expect(mockContractService.signContract).toHaveBeenCalledWith(
        contractId,
        expect.objectContaining({
          signerRole: 'CUSTOMER',
          signerName: 'Nguyen Van A',
          signerEmail: 'owner@enterprise.com',
        }),
        expect.any(String),
        {
          userId: '507f1f77bcf86cd799439011',
          email: 'owner@enterprise.com',
          isPlatformAdmin: false,
          roles: ['CUSTOMER'],
        },
      );

      await request(app.getHttpServer())
        .post(`/enterprise-contracts/${contractId}/sign`)
        .set('Authorization', 'Bearer valid-token')
        .send({
          signerRole: 'CUSTOMER',
          signerName: 'Nguyen Van A',
          signerTitle: 'Director',
          signerEmail: 'owner@enterprise.com',
        })
        .expect(201);

      expect(mockContractService.signContract).toHaveBeenLastCalledWith(
        contractId,
        expect.objectContaining({ signerRole: 'CUSTOMER' }),
        expect.any(String),
        {
          userId: '507f1f77bcf86cd799439011',
          email: 'owner@enterprise.com',
          isPlatformAdmin: false,
          roles: ['CUSTOMER'],
        },
      );
    });
  });

  describe('EnterpriseContractService Ownership & Role Enforcement', () => {
    const ownerUserId = new Types.ObjectId().toHexString();
    const otherUserId = new Types.ObjectId().toHexString();
    const orgAId = new Types.ObjectId().toHexString();
    const orgBId = new Types.ObjectId().toHexString();
    const contractId = new Types.ObjectId();

    const makeValidContract = () => ({
      _id: contractId,
      contractNumber: 'ALSM-CTR-2026-001',
      customerUserId: ownerUserId,
      organizationId: orgAId,
      totalValue: 110000000,
      serviceMode: 'SELF_SERVICE',
      effectiveDate: '2026-11-01',
      endDate: '2027-10-31',
      scope: { screensQuota: 100, programsQuota: 50, storageGb: 20 },
      commercialTerms: { subtotal: 100000000, vatRate: 10, vatAmount: 10000000, totalValue: 110000000 },
      customer: {
        companyName: 'CONG TY CO PHAN CONG NGHE ABC',
        taxId: '0102182292',
        businessAddress: '123 Le Loi, Quan 1, TP. Ho Chi Minh',
        representativeName: 'Nguyen Van A',
        representativeTitle: 'Tong Giam Doc',
        contactEmail: 'owner@abc.com.vn',
        contactPhone: '+84 28 3822 8888',
      },
      signingProcess: {
        customerSigningStatus: 'PENDING',
        providerSigningStatus: 'PENDING',
      },
      auditTrail: [],
    });

    let contractsCol: any;
    let invoicesCol: any;
    let usersCol: any;
    let profilesCol: any;
    let service: EnterpriseContractService;

    beforeEach(() => {
      contractsCol = {
        findOne: jest.fn(),
        updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
      };
      invoicesCol = {
        findOne: jest.fn(),
        insertOne: jest.fn().mockResolvedValue({ insertedId: new Types.ObjectId() }),
        updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
      };
      usersCol = {
        findOne: jest.fn().mockResolvedValue(null),
      };
      profilesCol = {
        findOne: jest.fn().mockResolvedValue({ signatoryConfig: { autoCounterSignEnabled: false } }),
      };

      const mockConnection = {
        getClient: () => ({
          withSession: (work: (session: unknown) => Promise<unknown>) =>
            work({ withTransaction: (run: () => Promise<unknown>) => run() }),
        }),
        db: {
          collection: jest.fn((name: string) => {
            if (name === 'contracts') return contractsCol;
            if (name === 'invoices') return invoicesCol;
            if (name === 'users') return usersCol;
            if (name === 'provider_company_profiles') return profilesCol;
            return { findOne: jest.fn().mockResolvedValue(null), updateOne: jest.fn(), insertOne: jest.fn() };
          }),
        },
      };

      service = new EnterpriseContractService(mockConnection as never);
    });

    it('rejects a contract draft that points to a missing workspace before accessing its terms', async () => {
      await expect(service.createContract({ organizationId: orgAId } as never, ownerUserId))
        .rejects.toMatchObject({ response: { code: 'CONTRACT_ORGANIZATION_NOT_FOUND' } });
    });

    it.each([false, true])('rejects provisioning of a contract that points to a missing workspace (retry: %s)', async (force) => {
      contractsCol.findOne.mockResolvedValue({ ...makeValidContract(), status: 'ACTIVE', activationStatus: 'COMPLETED' });
      invoicesCol.findOne.mockResolvedValue({ status: 'PAID' });

      await expect(service.activateContractAndProvisionWeb3(contractId.toHexString(), ownerUserId, { force }))
        .rejects.toMatchObject({ response: { code: 'CONTRACT_WORKSPACE_MISSING' } });
      expect(contractsCol.updateOne).not.toHaveBeenCalled();
    });

    it('denies signContract without authenticated actor', async () => {
      await expect(
        service.signContract(contractId.toHexString(), {
          signerRole: 'CUSTOMER',
          signerName: 'Anonymous',
          signerTitle: 'CEO',
          signerEmail: 'anon@evil.com',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(contractsCol.updateOne).not.toHaveBeenCalled();
    });

    it('denies cross-customer signing on another customer contract', async () => {
      contractsCol.findOne.mockResolvedValueOnce(makeValidContract());
      usersCol.findOne.mockResolvedValueOnce({ organizationId: orgBId });

      await expect(
        service.signContract(
          contractId.toHexString(),
          {
            signerRole: 'CUSTOMER',
            signerName: 'Attacker',
            signerTitle: 'Director',
            signerEmail: 'attacker@other.com',
          },
          '10.0.0.1',
          { userId: otherUserId, email: 'attacker@other.com', isPlatformAdmin: false, roles: ['CUSTOMER'] },
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);

      expect(contractsCol.updateOne).not.toHaveBeenCalled();
    });

    it('denies customer from signing with signerRole ALSM_PROVIDER even on their own contract', async () => {
      contractsCol.findOne.mockResolvedValueOnce(makeValidContract());

      await expect(
        service.signContract(
          contractId.toHexString(),
          {
            signerRole: 'ALSM_PROVIDER',
            signerName: 'Owner Forging ALSM',
            signerTitle: 'CEO',
            signerEmail: 'owner@abc.com.vn',
          },
          '10.0.0.1',
          { userId: ownerUserId, email: 'owner@abc.com.vn', isPlatformAdmin: false, roles: ['CUSTOMER'] },
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);

      expect(contractsCol.updateOne).not.toHaveBeenCalled();
    });

    it('allows contract owner to sign as CUSTOMER and records Backend-verified actor identity', async () => {
      const contract = makeValidContract();
      contractsCol.findOne.mockResolvedValue(contract);
      jest.spyOn(service, 'getContractDetail').mockResolvedValueOnce({ id: contractId.toHexString() } as any);

      await service.signContract(
        contractId.toHexString(),
        {
          signerRole: 'CUSTOMER',
          signerName: 'Nguyen Van A',
          signerTitle: 'Tong Giam Doc',
          signerEmail: 'owner@abc.com.vn',
        },
        '203.0.113.10',
        { userId: ownerUserId, email: 'owner@abc.com.vn', isPlatformAdmin: false, roles: ['CUSTOMER'] },
      );

      expect(contractsCol.updateOne).toHaveBeenCalledTimes(1);
      const updatePayload = contractsCol.updateOne.mock.calls[0][1];
      expect(updatePayload.$set.signingProcess.customerSigner).toEqual(
        expect.objectContaining({
          authenticatedUserId: ownerUserId,
          authenticatedEmail: 'owner@abc.com.vn',
          ipAddress: '203.0.113.10',
        }),
      );
      expect(updatePayload.$push.auditTrail).toEqual(
        expect.objectContaining({
          action: 'CONTRACT_SIGNED_CUSTOMER',
          actorUserId: ownerUserId,
          actorEmail: 'owner@abc.com.vn',
        }),
      );
    });

    it('allows internal staff/admin to sign as ALSM_PROVIDER', async () => {
      const contract = makeValidContract();
      contractsCol.findOne.mockResolvedValue(contract);
      jest.spyOn(service, 'getContractDetail').mockResolvedValueOnce({ id: contractId.toHexString() } as any);

      await service.signContract(
        contractId.toHexString(),
        {
          signerRole: 'ALSM_PROVIDER',
          signerName: 'ALSM Director',
          signerTitle: 'General Director',
          signerEmail: 'director@alsm.io',
        },
        '10.10.10.2',
        { userId: 'staff-1', email: 'director@alsm.io', isPlatformAdmin: false, roles: ['INTERNAL_SALES'] },
      );

      expect(contractsCol.updateOne).toHaveBeenCalledTimes(1);
      const updatePayload = contractsCol.updateOne.mock.calls[0][1];
      expect(updatePayload.$set.signingProcess.providerSigningStatus).toBe('SIGNED');
      expect(updatePayload.$set.signingProcess.alsmSigner).toEqual(
        expect.objectContaining({
          authenticatedUserId: 'staff-1',
          authenticatedEmail: 'director@alsm.io',
        }),
      );
    });

    it('denies cross-customer getContractInvoice and allows owner & platform admin', async () => {
      const contract = makeValidContract();
      const invoice = {
        _id: new Types.ObjectId(),
        invoiceNumber: 'INV-2026-001',
        contractId: contractId.toHexString(),
        contractNumber: contract.contractNumber,
        amountVnd: 110000000,
        status: 'ISSUED',
      };
      contractsCol.findOne.mockResolvedValue(contract);
      invoicesCol.findOne.mockResolvedValue(invoice);
      usersCol.findOne.mockResolvedValue({ organizationId: orgBId });

      await expect(
        service.getContractInvoice(contractId.toHexString(), {
          userId: otherUserId,
          email: 'attacker@other.com',
          isPlatformAdmin: false,
          roles: ['CUSTOMER'],
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);

      const ownerRes = await service.getContractInvoice(contractId.toHexString(), {
        userId: ownerUserId,
        email: 'owner@abc.com.vn',
        isPlatformAdmin: false,
        roles: ['CUSTOMER'],
      });
      expect(ownerRes.invoiceNumber).toBe('INV-2026-001');

      const adminRes = await service.getContractInvoice(contractId.toHexString(), {
        userId: 'admin-1',
        email: 'admin@alsm.io',
        isPlatformAdmin: true,
        roles: ['PLATFORM_ADMIN'],
      });
      expect(adminRes.invoiceNumber).toBe('INV-2026-001');
    });

    it('matches customer organizationId in buildTenancyFilter for getDashboardStats', async () => {
      const findMock = jest.fn().mockReturnValue({
        toArray: jest.fn().mockResolvedValue([]),
      });
      contractsCol.find = findMock;
      usersCol.findOne.mockResolvedValueOnce({ organizationId: orgAId });

      await service.getDashboardStats({
        userId: otherUserId,
        userEmail: 'member@org-a.vn',
        isPlatformAdmin: false,
      });

      expect(findMock).toHaveBeenCalledTimes(1);
      const filter = findMock.mock.calls[0][0];
      const tenancyOr = filter.$and?.[0]?.$or ?? filter.$or;
      expect(tenancyOr).toEqual(
        expect.arrayContaining([
          { 'customer.contactEmail': 'member@org-a.vn' },
          { organizationId: orgAId },
          { organizationId: new Types.ObjectId(orgAId) },
        ]),
      );
    });

    it('recommends the lead customer organization in getSelectableCustomers when leadId is passed', async () => {
      const leadId = new Types.ObjectId();
      const trialOrgId = new Types.ObjectId();
      const customerUserId = new Types.ObjectId();
      const makeCursor = (docs: any[]) => ({
        sort: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        toArray: jest.fn().mockResolvedValue(docs),
      });

      const orgsCol = {
        find: jest.fn((query: any) => {
          if (query?.type === 'SELF_SERVICE') {
            return makeCursor([
              {
                _id: trialOrgId,
                name: "Cuong's Workspace",
                type: 'SELF_SERVICE',
                legalProfile: {
                  legalCompanyName: "Cuong's Workspace",
                  taxId: '1234567890',
                  registeredAddress: 'Cty TNHH 1TV',
                  legalRepresentative: 'Nguyen Xuan Cuong',
                  representativeTitle: 'Authorized Signatory / Director',
                },
              },
            ]);
          }
          return makeCursor([]);
        }),
        findOne: jest.fn().mockResolvedValue(null),
      };
      const leadsCol = {
        find: jest.fn().mockReturnValue(makeCursor([])),
        findOne: jest.fn().mockResolvedValue({
          _id: leadId,
          company: 'Client Workspace',
          contactName: 'cuongnxde180042',
          contactEmail: 'cuong@fpt.edu.vn',
          stage: 'NEW',
        }),
      };
      usersCol.findOne.mockResolvedValueOnce({ _id: customerUserId, organizationId: trialOrgId });

      const mockConn = {
        db: {
          collection: jest.fn((name: string) => {
            if (name === 'organizations') return orgsCol;
            if (name === 'leads') return leadsCol;
            if (name === 'users') return usersCol;
            return { findOne: jest.fn(), find: jest.fn() };
          }),
        },
      };
      const localService = new EnterpriseContractService(mockConn as never);

      const res = await localService.getSelectableCustomers(
        { userId: 'admin-1', isPlatformAdmin: true },
        { leadId: leadId.toHexString() },
      );

      expect(res.recommendedOrganizationId).toBe(trialOrgId.toHexString());
      expect(res.organizations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: trialOrgId.toHexString(),
            name: "Cuong's Workspace",
            hasSavedLegalProfile: true,
            taxId: '1234567890',
            businessAddress: 'Cty TNHH 1TV',
            representativeName: 'Nguyen Xuan Cuong',
          }),
        ]),
      );
      expect(res.leads).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: leadId.toHexString(),
            companyName: 'Client Workspace',
            stage: 'NEW',
          }),
        ]),
      );
    });

    it('binds customerUserId from customer.contactEmail and persists billingTerms on createContract', async () => {
      const matchedUserId = new Types.ObjectId();
      const orgId = new Types.ObjectId();
      const insertOne = jest.fn().mockResolvedValue({ insertedId: new Types.ObjectId() });
      const contractsColLocal = {
        findOne: jest.fn(),
        insertOne,
      };
      const orgsColLocal = {
        findOne: jest.fn().mockResolvedValue({
          _id: orgId,
          name: "Cuong's Workspace",
          legalProfile: {
            legalCompanyName: 'Cty TNHH 1TV Official',
            taxId: '1234567890',
            registeredAddress: 'Da Nang Legal Address',
            legalRepresentative: 'Nguyen Xuan Cuong',
            representativeTitle: 'Director',
            contactEmail: 'cuong@fpt.edu.vn',
            contactPhone: '0336810459',
          },
        }),
      };
      const usersColLocal = {
        findOne: jest.fn().mockResolvedValue({ _id: matchedUserId }),
      };
      const emptyCol = {
        findOne: jest.fn().mockResolvedValue(null),
      };
      const mockConn = {
        db: {
          collection: jest.fn((name: string) => {
            if (name === 'contracts') return contractsColLocal;
            if (name === 'organizations') return orgsColLocal;
            if (name === 'users') return usersColLocal;
            return emptyCol;
          }),
        },
      };
      const localService = new EnterpriseContractService(mockConn as never);
      jest.spyOn(localService as any, 'mapFullContract').mockImplementation(async (doc: any) => doc);

      const created: any = await localService.createContract(
        {
          title: 'Enterprise Agreement',
          serviceMode: 'SELF_SERVICE_CONVERSION',
          contractType: 'SELF_SERVICE_SUBSCRIPTION',
          organizationId: orgId.toHexString(),
          planTier: 'Enterprise Core Modernization',
          effectiveDate: '2026-12-16',
          endDate: '2027-12-16',
          customer: {
            companyName: 'Tampered Client Workspace',
            taxId: '9999999999',
            businessAddress: 'Tampered Address',
            representativeName: 'Tampered Rep',
            representativeTitle: 'Staff',
            contactEmail: 'Cuong@FPT.edu.vn',
          },
          scope: { screensQuota: 100, programsQuota: 20, storageGb: 50 },
          commercialTerms: { totalValue: 10000, currency: 'VND', discountPercent: 0, vatRate: 10 },
          billingTerms: {
            mode: 'ONE_TIME',
            stages: [
              {
                name: 'Initial payment',
                basisPoints: 10000,
                trigger: 'SIGNED',
                days: 0,
              },
            ],
          },
        } as any,
        new Types.ObjectId().toHexString(),
      );

      expect(usersColLocal.findOne).toHaveBeenCalledWith(
        { email: 'cuong@fpt.edu.vn' },
        { projection: { _id: 1 } },
      );
      expect(insertOne).toHaveBeenCalledTimes(1);
      const insertedDoc = insertOne.mock.calls[0][0];
      expect(insertedDoc.customerUserId).toEqual(matchedUserId);
      expect(insertedDoc.billingTerms).toEqual(
        expect.objectContaining({
          mode: 'ONE_TIME',
          stages: expect.arrayContaining([
            expect.objectContaining({ name: 'Initial payment', basisPoints: 10000 }),
          ]),
        }),
      );
      expect(insertedDoc.customer).toEqual(
        expect.objectContaining({
          companyName: 'Cty TNHH 1TV Official',
          taxId: '1234567890',
          businessAddress: 'Da Nang Legal Address',
          representativeName: 'Nguyen Xuan Cuong',
          contactPhone: '0336810459',
        }),
      );
      expect(created.customerUserId).toEqual(matchedUserId);
    });

    it('sends SMS OTP via PhoneVerificationService when SMS_PROVIDER is configured', async () => {
      const contract = makeValidContract();
      (contract.customer as any).contactPhone = '0336810459';
      contractsCol.findOne.mockResolvedValue(contract);

      const otpsCol = {
        updateMany: jest.fn().mockResolvedValue({ modifiedCount: 0 }),
        insertOne: jest.fn().mockResolvedValue({ insertedId: new Types.ObjectId() }),
        findOne: jest.fn().mockResolvedValue(null),
      };
      const orgsCol = { findOne: jest.fn().mockResolvedValue(null) };
      const mockConn = {
        db: {
          collection: jest.fn((name: string) => {
            if (name === 'contracts') return contractsCol;
            if (name === 'organizations') return orgsCol;
            if (name === 'contract_signing_otps') return otpsCol;
            if (name === 'users') return usersCol;
            return { findOne: jest.fn() };
          }),
        },
      };
      const mailService = { sendContractSigningOtpEmail: jest.fn() };
      const config = { get: jest.fn((key: string) => (key === 'SMS_PROVIDER' ? 'ESMS' : undefined)) };
      const phoneVerification = {
        requestOtp: jest.fn().mockResolvedValue({ sent: true, retryAfterSeconds: 60 }),
        verifyOtp: jest.fn().mockResolvedValue(true),
      };

      const localService = new EnterpriseContractService(
        mockConn as never,
        mailService as never,
        config as never,
        undefined,
        undefined,
        undefined,
        undefined,
        phoneVerification as never,
      );

      const res = await localService.requestCustomerSigningOtp(contractId.toHexString(), {
        userId: ownerUserId,
        email: 'owner@abc.com.vn',
        isPlatformAdmin: false,
        roles: ['CUSTOMER'],
      });

      expect(phoneVerification.requestOtp).toHaveBeenCalledWith(ownerUserId, '+84336810459');
      expect(mailService.sendContractSigningOtpEmail).not.toHaveBeenCalled();
      expect(res).toEqual(
        expect.objectContaining({
          sent: true,
          channel: 'SMS',
          maskedTarget: '+84******459',
        }),
      );
    });

    it('falls back to Email OTP when SMS_PROVIDER is DISABLED and verifies OTP before completing signContract', async () => {
      const contract = makeValidContract();
      (contract.customer as any).contactPhone = '0336810459';
      contractsCol.findOne.mockResolvedValue(contract);

      let storedOtpRecord: any = null;
      const otpsCol = {
        findOne: jest.fn().mockImplementation(async () => storedOtpRecord),
        updateMany: jest.fn().mockResolvedValue({ modifiedCount: 0 }),
        insertOne: jest.fn().mockImplementation(async (doc: any) => {
          storedOtpRecord = { _id: new Types.ObjectId(), ...doc };
          return { insertedId: storedOtpRecord._id };
        }),
        updateOne: jest.fn().mockImplementation(async (_filter: any, update: any) => {
          if (update?.$set?.consumedAt) {
            storedOtpRecord.consumedAt = update.$set.consumedAt;
          }
          if (update?.$inc?.failedAttempts) {
            storedOtpRecord.failedAttempts = (storedOtpRecord.failedAttempts || 0) + update.$inc.failedAttempts;
          }
          return { modifiedCount: 1 };
        }),
      };
      const mockConn = {
        db: {
          collection: jest.fn((name: string) => {
            if (name === 'contracts') return contractsCol;
            if (name === 'contract_signing_otps') return otpsCol;
            if (name === 'invoices') return invoicesCol;
            if (name === 'users') return usersCol;
            if (name === 'provider_company_profiles') return profilesCol;
            return { findOne: jest.fn().mockResolvedValue(null), updateOne: jest.fn(), insertOne: jest.fn() };
          }),
        },
      };
      const mailService = {
        sendContractSigningOtpEmail: jest.fn().mockResolvedValue(true),
        sendContractSignedNotification: jest.fn().mockResolvedValue(true),
      };
      const config = { get: jest.fn(() => 'DISABLED') };

      const localService = new EnterpriseContractService(
        mockConn as never,
        mailService as never,
        config as never,
      );
      jest.spyOn(localService, 'getContractDetail').mockResolvedValue({ id: contractId.toHexString() } as any);

      const otpRes = await localService.requestCustomerSigningOtp(contractId.toHexString(), {
        userId: ownerUserId,
        email: 'owner@abc.com.vn',
        isPlatformAdmin: false,
        roles: ['CUSTOMER'],
      });

      expect(otpRes).toEqual(
        expect.objectContaining({
          sent: true,
          channel: 'EMAIL',
          registeredPhone: '+84******459',
        }),
      );
      expect(mailService.sendContractSigningOtpEmail).toHaveBeenCalledTimes(1);
      const sentCode = mailService.sendContractSigningOtpEmail.mock.calls[0][0].code;
      expect(sentCode).toMatch(/^\d{6}$/);

      await expect(
        localService.signContract(
          contractId.toHexString(),
          {
            signerRole: 'CUSTOMER',
            signerName: 'Nguyen Van A',
            signerTitle: 'Director',
            signerEmail: 'owner@abc.com.vn',
            otpCode: '000000',
            requireOtp: true,
          } as any,
          '127.0.0.1',
          { userId: ownerUserId, email: 'owner@abc.com.vn', isPlatformAdmin: false, roles: ['CUSTOMER'] },
        ),
      ).rejects.toThrow(/OTP/i);

      await localService.signContract(
        contractId.toHexString(),
        {
          signerRole: 'CUSTOMER',
          signerName: 'Nguyen Van A',
          signerTitle: 'Director',
          signerEmail: 'owner@abc.com.vn',
          otpCode: sentCode,
          requireOtp: true,
        } as any,
        '127.0.0.1',
        { userId: ownerUserId, email: 'owner@abc.com.vn', isPlatformAdmin: false, roles: ['CUSTOMER'] },
      );

      expect(contractsCol.updateOne).toHaveBeenCalledTimes(1);
      expect(storedOtpRecord.consumedAt).toBeInstanceOf(Date);
    });

    it('R-01: denies submitContractPayment from another organization/customer and allows contract owner', async () => {
      const signedContract = {
        ...makeValidContract(),
        status: 'SIGNED',
        signingProcess: { customerSigningStatus: 'SIGNED', providerSigningStatus: 'SIGNED' },
      };
      contractsCol.findOne.mockResolvedValue(signedContract);
      usersCol.findOne.mockResolvedValue({ organizationId: orgBId });

      await expect(
        service.submitContractPayment(
          contractId.toHexString(),
          { transactionRef: 'TX-OTHER' },
          otherUserId,
          'attacker@other.com',
          { userId: otherUserId, email: 'attacker@other.com', isPlatformAdmin: false, roles: ['CUSTOMER'] },
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(contractsCol.updateOne).not.toHaveBeenCalled();

      jest.spyOn(service, 'getContractDetail').mockResolvedValueOnce({ id: contractId.toHexString() } as any);
      usersCol.findOne.mockResolvedValueOnce({
        _id: ownerUserId,
        organizationId: orgAId,
        email: 'owner@abc.com.vn',
        isActive: true,
        isLocked: false,
        isEmailVerified: true,
      });
      await service.submitContractPayment(
        contractId.toHexString(),
        { transactionRef: 'TX-OWNER' },
        ownerUserId,
        'owner@abc.com.vn',
        { userId: ownerUserId, email: 'owner@abc.com.vn', isPlatformAdmin: false, roles: ['CUSTOMER'] },
      );
      expect(contractsCol.updateOne).toHaveBeenCalledTimes(1);
    });

    it('R-02: denies confirmContractPayment, activateContract, and retryProvisioning for non-admin customer', async () => {
      const signedContract = {
        ...makeValidContract(),
        status: 'Payment Verification',
      };
      contractsCol.findOne.mockResolvedValue(signedContract);

      await expect(
        service.confirmContractPayment(
          contractId.toHexString(),
          { note: 'self-approve' },
          ownerUserId,
          { userId: ownerUserId, email: 'owner@abc.com.vn', isPlatformAdmin: false, roles: ['CUSTOMER'] },
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);

      await expect(
        service.activateContract(contractId.toHexString(), ownerUserId, {
          userId: ownerUserId,
          email: 'owner@abc.com.vn',
          isPlatformAdmin: false,
          roles: ['CUSTOMER'],
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);

      await expect(
        service.retryProvisioning(contractId.toHexString(), ownerUserId, {
          userId: ownerUserId,
          email: 'owner@abc.com.vn',
          isPlatformAdmin: false,
          roles: ['CUSTOMER'],
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);

      expect(contractsCol.updateOne).not.toHaveBeenCalled();
    });
  });
});
