import { Body, Controller, Get, Param, ParseIntPipe, Post, Query, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../../../shared/security/jwt-auth.guard';
import { CurrentUser } from '../../../shared/security/current-user.decorator';
import { CurrentSessionGuard } from '../../../shared/security/current-session.guard';
import { AuthenticatedUser } from '../../../shared/logging/request-id.middleware';
import { ContractBillingService } from '../application/contract-billing.service';

@Controller('enterprise-contracts')
@UseGuards(JwtAuthGuard)
export class ContractBillingController {
  constructor(private readonly billing: ContractBillingService) {}

  @Get('billing/receivables')
  receivables(@CurrentUser() user: AuthenticatedUser, @Query() query: Record<string, string>) {
    return this.billing.receivables(user.userId, query);
  }

  @Get(':id/billing')
  overview(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string) {
    return this.billing.overview(id, user.userId);
  }

  @Get(':id/billing/history')
  history(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string, @Query('before') before?: string) {
    return this.billing.history(id, user.userId, before);
  }

  @Get(':id/billing/invoices/:invoiceId')
  invoice(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string, @Param('invoiceId') invoiceId: string) {
    return this.billing.paymentRequest(id, invoiceId, user.userId);
  }

  @Post('billing/reconcile/:transactionId')
  @UseGuards(CurrentSessionGuard)
  reconcile(@CurrentUser() user: AuthenticatedUser, @Param('transactionId') transactionId: string, @Body() body: { invoiceId: string; reason: string }) {
    return this.billing.reconcileManually(user.userId, transactionId, body.invoiceId, body.reason);
  }

  @Post(':id/billing/milestones/:sequence')
  @UseGuards(CurrentSessionGuard)
  milestone(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string, @Param('sequence', ParseIntPipe) sequence: number, @Body() body: Record<string, unknown>) {
    return this.billing.updateMilestone(id, sequence, user.userId, body);
  }

  @Post(':id/billing/amendments')
  @UseGuards(CurrentSessionGuard)
  amend(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.billing.amend(id, user.userId, body);
  }
}
