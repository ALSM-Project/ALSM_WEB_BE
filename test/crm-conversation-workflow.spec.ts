import { Types } from 'mongoose';
import { CrmConversationService } from '../src/modules/crm/application/crm-conversation.service';
import { ConversationStatus, ConversationChannel } from '../src/modules/crm/infrastructure/crm-conversation.schema';

describe('CrmConversationService - Convert to Lead and CRM Workflow', () => {
  let service: CrmConversationService;
  let mockConversationModel: any;
  let mockMessageModel: any;
  let mockLeadModel: any;
  let mockWsService: any;

  beforeEach(() => {
    mockConversationModel = {
      findById: jest.fn(),
      find: jest.fn(),
      updateOne: jest.fn(),
      updateMany: jest.fn(),
      create: jest.fn(),
    };

    mockMessageModel = {
      create: jest.fn(),
      find: jest.fn(),
      updateMany: jest.fn(),
    };

    mockLeadModel = {
      findById: jest.fn(),
      find: jest.fn(),
      create: jest.fn(),
    };

    mockWsService = {
      broadcastConversationUpdated: jest.fn(),
      broadcastMessageToRoom: jest.fn(),
    };

    service = new CrmConversationService(
      mockConversationModel,
      mockMessageModel,
      mockLeadModel,
      mockWsService,
    );
  });

  it('should successfully convert conversation to a new CRM Lead', async () => {
    const convId = new Types.ObjectId().toString();
    const mockConv: any = {
      _id: new Types.ObjectId(convId),
      title: 'Need 50 Screens Migration',
      customerName: 'Hoang Nguyen',
      customerEmail: 'hoang@example.com',
      customerPhone: '0987654321',
      companyName: 'TechCorp Vietnam',
      channel: ConversationChannel.PORTAL,
      status: ConversationStatus.OPEN,
      lastMessage: 'Can you provide quote for 50 screens?',
      save: jest.fn().mockResolvedValue(true),
    };

    mockConversationModel.findById.mockResolvedValue(mockConv);

    const createdLeadId = new Types.ObjectId();
    const createdLeadDoc: any = {
      _id: createdLeadId,
      title: 'TechCorp Vietnam - Modernization Deal',
      stage: 'NEW',
      dealValue: 150000000,
      contactEmail: 'hoang@example.com',
      contactName: 'Hoang Nguyen',
      company: 'TechCorp Vietnam',
      conversationId: mockConv._id,
    };

    mockLeadModel.create.mockResolvedValue(createdLeadDoc);

    const result = await service.convertToLead(
      'user-123',
      'sales@alsm.io',
      'Alex Sales',
      convId,
      {
        companyName: 'TechCorp Vietnam',
        businessRequirements: 'Migrate 50 Oracle Forms to Next.js',
        estimatedScreens: 50,
        estimatedPrograms: 10,
        estimatedValue: 150000000,
        priority: 'HIGH',
        notes: 'Client has budget approved for Q4',
      },
    );

    expect(result.success).toBe(true);
    expect(result.leadId).toBe(createdLeadId.toString());
    expect(result.isExistingLinked).toBe(false);
    expect(mockConv.leadId).toEqual(createdLeadId);
    expect(mockConv.status).toBe(ConversationStatus.IN_PROGRESS);
    expect(mockConv.save).toHaveBeenCalled();
    expect(mockWsService.broadcastConversationUpdated).toHaveBeenCalledWith(
      expect.objectContaining({
        id: convId,
        leadId: createdLeadId.toString(),
      }),
    );
  });

  it('should prevent converting the same conversation more than once', async () => {
    const convId = new Types.ObjectId().toString();
    const existingLeadId = new Types.ObjectId();
    const mockConv: any = {
      _id: new Types.ObjectId(convId),
      title: 'Already Converted',
      leadId: existingLeadId,
      customerEmail: 'test@example.com',
    };

    mockConversationModel.findById.mockResolvedValue(mockConv);

    await expect(
      service.convertToLead('user-123', 'sales@alsm.io', 'Alex', convId, {}),
    ).rejects.toThrow('already linked');
  });

  it('should support linking conversation to an existing Lead when requested', async () => {
    const convId = new Types.ObjectId().toString();
    const existingLeadId = new Types.ObjectId().toString();

    const mockConv: any = {
      _id: new Types.ObjectId(convId),
      title: 'Follow-up question',
      customerName: 'Hoang Nguyen',
      customerEmail: 'hoang@example.com',
      status: ConversationStatus.OPEN,
      save: jest.fn().mockResolvedValue(true),
    };

    const mockExistingLead: any = {
      _id: new Types.ObjectId(existingLeadId),
      title: 'TechCorp Enterprise',
      stage: 'QUALIFIED',
      dealValue: 200000000,
      contactEmail: 'hoang@example.com',
      contactName: 'Hoang Nguyen',
      company: 'TechCorp',
      interactions: [],
      save: jest.fn().mockResolvedValue(true),
    };

    mockConversationModel.findById.mockResolvedValue(mockConv);
    mockLeadModel.findById.mockResolvedValue(mockExistingLead);

    const result = await service.convertToLead(
      'user-123',
      'sales@alsm.io',
      'Alex',
      convId,
      {
        existingLeadId,
        notes: 'Customer inquiring about maintenance terms for existing deal',
      },
    );

    expect(result.success).toBe(true);
    expect(result.leadId).toBe(existingLeadId);
    expect(result.isExistingLinked).toBe(true);
    expect(mockConv.leadId).toEqual(mockExistingLead._id);
    expect(mockExistingLead.interactions.length).toBe(1);
    expect(mockExistingLead.save).toHaveBeenCalled();
  });

  it('should prune dangling leadId references in listConversations when Lead was deleted', async () => {
    const staleConvId = new Types.ObjectId();
    const validConvId = new Types.ObjectId();
    const deletedLeadId = new Types.ObjectId();
    const validLeadId = new Types.ObjectId();

    mockConversationModel.find.mockReturnValue({
      sort: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue([
          { _id: staleConvId, title: 'Deleted Lead Conv', status: 'OPEN', channel: 'PORTAL', customerEmail: 'a@example.com', leadId: deletedLeadId },
          { _id: validConvId, title: 'Active Lead Conv', status: 'IN_PROGRESS', channel: 'PORTAL', customerEmail: 'b@example.com', leadId: validLeadId },
        ]),
      }),
    });

    mockLeadModel.find.mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue([{ _id: validLeadId }]),
      }),
    });

    const items = await service.listConversations({});
    expect(items[0].leadId).toBeUndefined();
    expect(items[1].leadId).toBe(validLeadId.toString());
    expect(mockConversationModel.updateMany).toHaveBeenCalledWith(
      { _id: { $in: [staleConvId] } },
      { $unset: { leadId: '' } },
    );
  });

  it('should allow re-converting a conversation when its previous Lead was deleted', async () => {
    const convId = new Types.ObjectId().toString();
    const deletedLeadId = new Types.ObjectId();
    const newLeadId = new Types.ObjectId();
    const mockConv: any = {
      _id: new Types.ObjectId(convId),
      title: 'Reopened Conversation',
      customerName: 'Huong Vi',
      customerEmail: 'huongvi114@gmail.com',
      companyName: 'Client Workspace',
      status: ConversationStatus.OPEN,
      leadId: deletedLeadId,
      set: jest.fn((key: string, val: any) => {
        mockConv[key] = val;
      }),
      save: jest.fn().mockResolvedValue(true),
    };

    mockConversationModel.findById.mockResolvedValue(mockConv);
    mockLeadModel.findById.mockResolvedValue(null);
    mockLeadModel.create.mockResolvedValue({
      _id: newLeadId,
      title: 'Client Workspace - Modernization Deal',
      stage: 'NEW',
      dealValue: 0,
      contactEmail: 'huongvi114@gmail.com',
      contactName: 'Huong Vi',
      company: 'Client Workspace',
    });

    const result = await service.convertToLead('user-123', 'sales@alsm.io', 'Alex', convId, {});
    expect(result.success).toBe(true);
    expect(result.leadId).toBe(newLeadId.toString());
    expect(mockConv.set).toHaveBeenCalledWith('leadId', undefined);
    expect(mockConv.leadId).toEqual(newLeadId);
  });

  it('should report isLinked=false in checkLeadStatus when linked Lead no longer exists', async () => {
    const convId = new Types.ObjectId();
    const deletedLeadId = new Types.ObjectId();

    mockConversationModel.findById.mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        _id: convId,
        customerEmail: 'huongvi114@gmail.com',
        companyName: 'Client Workspace',
        leadId: deletedLeadId,
      }),
    });
    mockLeadModel.findById.mockReturnValue({
      lean: jest.fn().mockResolvedValue(null),
    });
    mockLeadModel.find.mockReturnValue({
      sort: jest.fn().mockReturnValue({
        limit: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue([]),
        }),
      }),
    });

    const status = await service.checkLeadStatus(convId.toString());
    expect(status.isLinked).toBe(false);
    expect(status.leadId).toBeUndefined();
    expect(mockConversationModel.updateOne).toHaveBeenCalledWith(
      { _id: convId },
      { $unset: { leadId: '' } },
    );
  });
});
