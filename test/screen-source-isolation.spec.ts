import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { ScreenService } from '../src/modules/conversions/application/screen.service';
import { ScreenService as CoreScreenService } from '../src/modules/screens/application/screen.service';

describe('BUG-009: Cross-Organization Screen Source Isolation', () => {
  const mockScreenModel = {
    findById: jest.fn(),
    findOne: jest.fn(),
    find: jest.fn(),
    deleteMany: jest.fn(),
  };
  const mockConversionJobModel = {
    findOne: jest.fn(),
    find: jest.fn(),
  };
  const mockOrganizationContext = {
    resolve: jest.fn(),
  };
  const mockProjects = {
    getForOrganization: jest.fn(),
  };

  let service: ScreenService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new ScreenService(
      mockScreenModel as never,
      mockConversionJobModel as never,
      mockOrganizationContext as never,
      mockProjects as never,
    );
  });

  it('denies getScreenSource when caller organization does not own screen.projectId', async () => {
    mockScreenModel.findById.mockReturnValueOnce({
      exec: jest.fn().mockResolvedValue({
        _id: '507f1f77bcf86cd799439011',
        projectId: 'proj-org-a',
        name: 'COSGN00.bms',
        sourceType: 'BMS',
      }),
    });
    mockOrganizationContext.resolve.mockResolvedValueOnce({ id: 'org-b' });
    mockProjects.getForOrganization.mockRejectedValueOnce(new ForbiddenException('Forbidden'));

    await expect(
      service.getScreenSource('507f1f77bcf86cd799439011', 'user-org-b', 'org-b'),
    ).rejects.toBeInstanceOf(ForbiddenException);

    expect(mockOrganizationContext.resolve).toHaveBeenCalledWith('user-org-b', 'org-b', 'proj-org-a');
    expect(mockProjects.getForOrganization).toHaveBeenCalledWith('proj-org-a', 'org-b');
  });

  it('denies deleteScreen when caller organization does not own projectId', async () => {
    mockOrganizationContext.resolve.mockResolvedValueOnce({ id: 'org-b' });
    mockProjects.getForOrganization.mockRejectedValueOnce(new ForbiddenException('Forbidden'));

    await expect(
      service.deleteScreen('proj-org-a', 'screen-1', 'user-org-b', 'org-b'),
    ).rejects.toBeInstanceOf(ForbiddenException);

    expect(mockScreenModel.deleteMany).not.toHaveBeenCalled();
  });
});

describe('BUG-010: Core ScreenService getById/delete Cross-Organization Isolation', () => {
  it('denies getById and delete when resolved organization does not own screen.organizationId', async () => {
    const mockRepo = {
      findById: jest
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          id: 'screen-a',
          organizationId: 'org-a',
          projectId: 'proj-a',
        }),
      delete: jest.fn(),
    };
    const mockOrgCtx = {
      resolve: jest.fn().mockResolvedValue({ id: 'org-b' }),
    };
    const coreService = new CoreScreenService(
      mockRepo as never,
      mockOrgCtx as never,
      {} as never,
    );

    await expect(coreService.getById('user-b', undefined, 'screen-a')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(coreService.delete('user-b', undefined, 'screen-a')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(mockRepo.delete).not.toHaveBeenCalled();
  });
});
