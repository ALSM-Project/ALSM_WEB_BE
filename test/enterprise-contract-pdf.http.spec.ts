import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import type { Connection } from 'mongoose';
import { randomUUID } from 'node:crypto';
import * as PDFKit from 'pdfkit';
import { RequireCurrentSessionService } from '../src/modules/auth/application/require-current-session.service';
import type { SessionRepository } from '../src/modules/auth/domain/session.repository';
import { EnterpriseContractPdfService } from '../src/modules/crm/application/enterprise-contract-pdf.service';
import { EnterpriseContractService } from '../src/modules/crm/application/enterprise-contract.service';
import { EnterpriseContractController } from '../src/modules/crm/presentation/enterprise-contract.controller';
import type { UserRepository } from '../src/modules/users/domain/user.repository';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const request = require('supertest');

const PDFDocument = (PDFKit as unknown as { default?: typeof PDFKit }).default ?? PDFKit;
const route = '/api/v1/enterprise-contracts/CONTRACT-TEST/pdf';
const owner = '111111111111111111111111';
const creator = '222222222222222222222222';
const other = '333333333333333333333333';
const contractOrg = '444444444444444444444444';
const sessionId = '555555555555555555555555';
const html = '<!doctype html><html><body>Contract fixture</body></html>';
const contract = {
  _id: '666666666666666666666666',
  contractNumber: 'CONTRACT-TEST',
  customerUserId: owner,
  createdByUserId: creator,
  organizationId: contractOrg,
  status: 'DRAFT',
};

function makePdf(): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument();
    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    doc.text('Contract fixture');
    doc.end();
  });
}

describe('Enterprise contract PDF and HTML HTTP authorization', () => {
  let app: INestApplication;
  let pdf: Buffer;
  const secret = `contract-test-${randomUUID()}`;
  const jwt = new JwtService({ secret });
  const findContract = jest.fn();
  const renderPdf = jest.fn();
  const renderHtml = jest.fn();
  const findSessions = jest.fn();

  function sessions(userId: string) {
    return [{ id: sessionId, userId, accessVersion: 'fixture', expiresAt: new Date(Date.now() + 60_000) }];
  }

  function token(userId: string, isPlatformAdmin = false) {
    return jwt.sign({ sub: userId, sid: sessionId, sv: 'fixture', email: 'account@example.invalid', isPlatformAdmin });
  }

  const getDocument = (path = route) => request(app.getHttpServer()).get(path);

  beforeAll(async () => {
    pdf = await makePdf();
    const invoices = { findOne: jest.fn().mockResolvedValue(null) };
    const collections = { contracts: { findOne: findContract }, invoices };
    const connection = {
      db: { collection: (name: keyof typeof collections) => collections[name] },
    } as unknown as Connection;
    const service = Object.assign(new EnterpriseContractService(connection), {
      mapFullContract: jest.fn().mockResolvedValue(contract),
      renderContractHtml: renderHtml,
    });
    const current = new RequireCurrentSessionService(
      { findActiveByUserId: findSessions } as unknown as SessionRepository,
      {
        findById: async (id: string) => ({
          id,
          isActive: true,
          isLocked: false,
          isEmailVerified: true,
          mustChangePassword: false,
        }),
      } as unknown as UserRepository,
    );
    const module = await Test.createTestingModule({
      controllers: [EnterpriseContractController],
      providers: [
        { provide: EnterpriseContractService, useValue: service },
        { provide: EnterpriseContractPdfService, useValue: { renderContractPdf: renderPdf } },
        { provide: JwtService, useValue: jwt },
        { provide: ConfigService, useValue: new ConfigService({ JWT_ACCESS_SECRET: secret }) },
        { provide: RequireCurrentSessionService, useValue: current },
      ],
    }).compile();
    app = module.createNestApplication({ logger: false });
    app.setGlobalPrefix('api/v1');
    await app.init();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    findContract.mockResolvedValue(contract);
    findSessions.mockImplementation(sessions);
    renderPdf.mockResolvedValue(pdf);
    renderHtml.mockReturnValue(html);
  });

  afterAll(async () => {
    await app?.close();
  });

  it.each([route, `${route}?format=html`])('requires authentication for %s', async (path) => {
    await getDocument(path).expect(401);
    expect(findContract).not.toHaveBeenCalled();
  });

  it.each([route, `${route}?format=html`])('denies an authenticated user without access to %s', async (path) => {
    await getDocument(path).auth(token(other), { type: 'bearer' }).expect(403);
    expect(renderPdf).not.toHaveBeenCalled();
    expect(renderHtml).not.toHaveBeenCalled();
  });

  it('does not infer contract membership from request-supplied organization context', async () => {
    await getDocument()
      .auth(token(other), { type: 'bearer' })
      .set('x-organization-id', contractOrg)
      .query({ organizationId: contractOrg })
      .expect(403);
    expect(renderPdf).not.toHaveBeenCalled();
  });

  it.each([owner, creator])('serves an actual PDF to the authorized account %s', async (userId) => {
    const response = await getDocument()
      .query({ download: 'true' })
      .auth(token(userId), { type: 'bearer' })
      .buffer(true)
      .expect(200)
      .expect('content-type', 'application/pdf')
      .expect('content-disposition', /attachment; filename=.*\.pdf/);
    expect(response.body).toEqual(pdf);
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
  });

  it('keeps the existing platform admin document access', async () => {
    await getDocument().auth(token(other, true), { type: 'bearer' }).expect(200);
  });

  it('serves authorized HTML using the requested locale', async () => {
    await getDocument()
      .query({ format: 'html', locale: 'en' })
      .auth(token(owner), { type: 'bearer' })
      .expect(200)
      .expect('content-type', /text\/html/)
      .expect(html);
    expect(renderHtml).toHaveBeenCalledWith(contract, 'en');
  });

  it.each(['expired', 'revoked'])('rejects a valid JWT for an %s session', async (state) => {
    const [session] = sessions(owner);
    findSessions.mockResolvedValueOnce([
      state === 'expired' ? { ...session, expiresAt: new Date(0) } : { ...session, revokedAt: new Date() },
    ]);
    await getDocument().auth(token(owner), { type: 'bearer' }).expect(401);
    expect(findContract).not.toHaveBeenCalled();
  });

  it('returns 404 when the contract is missing', async () => {
    findContract.mockResolvedValueOnce(null);
    await getDocument().auth(token(owner), { type: 'bearer' }).expect(404);
    expect(renderPdf).not.toHaveBeenCalled();
  });
});
