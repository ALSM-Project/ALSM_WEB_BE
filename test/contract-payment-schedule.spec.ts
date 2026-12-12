import { buildPaymentSchedule, PaymentStageStatus, roundPercentVnd, stageTiming } from '../src/modules/crm/domain/contract-payment-schedule';
import { allocation, containsScheduledReference, scheduledReference } from '../src/modules/crm/application/contract-billing.service';

const from = '2026-01-01';
const to = '2026-12-31';
const stage = { name: 'Initial', trigger: 'SIGNED', days: 3 };

describe('scheduled contract monetary and due-date rules', () => {
  it('allocates percentage remainder deterministically using integer VND', () => {
    const schedule = buildPaymentSchedule({ mode: 'INSTALLMENT', stages: [
      { ...stage, basisPoints: 3333 },
      { ...stage, basisPoints: 3333 },
      { ...stage, basisPoints: 3334 },
    ] }, 101, 'VND', from, to, 0);
    expect(schedule.stages.map(item => item.amountVnd)).toEqual([33, 34, 34]);
    expect(roundPercentVnd(101, 50)).toBe(51);
  });

  it.each([
    [{ mode: 'ONE_TIME', stages: [{ ...stage, amountVnd: 99 }] }, 'VND'],
    [{ mode: 'ONE_TIME', stages: [{ ...stage, amountVnd: 100 }] }, 'USD'],
    [{ mode: 'ONE_TIME', stages: [{ ...stage, amountVnd: 100, sequence: 2 }] }, 'VND'],
    [{ mode: 'INSTALLMENT', stages: [
      { ...stage, amountVnd: 40 }, { name: 'Late', trigger: 'FIXED_DATE', amountVnd: 60, paymentDate: '2027-01-01' },
    ] }, 'VND'],
    [{ mode: 'MILESTONE', stages: [
      { ...stage, amountVnd: 40 }, { name: 'Invalid', trigger: 'MILESTONE_ACCEPTED', amountVnd: 60, milestone: 2 },
    ] }, 'VND'],
  ])('rejects invalid payment terms before signing', (input, currency) => {
    expect(() => buildPaymentSchedule(input, 100, currency, from, to, 1)).toThrow();
  });

  it('anchors milestone payment on customer acceptance and fixed dates in Vietnam time', () => {
    const terms = buildPaymentSchedule({ mode: 'MILESTONE', stages: [
      { ...stage, amountVnd: 40 },
      { name: 'Project review', trigger: 'MILESTONE_ACCEPTED', amountVnd: 60, milestone: 1, days: 15 },
    ] }, 100, 'VND', from, to, 1);
    const signed = new Date('2026-03-02T00:00:00Z');
    expect(stageTiming(terms.stages[1], signed)).toBeUndefined();
    expect(stageTiming(terms.stages[1], signed, signed)?.dueAt.toISOString()).toBe('2026-03-17T00:00:00.000Z');
    expect(stageTiming({ ...terms.stages[0], trigger: 'FIXED_DATE', paymentDate: '2026-03-02' }, signed)?.activation.toISOString())
      .toBe('2026-03-01T17:00:00.000Z');
    expect(PaymentStageStatus.Overdue).toBe(5);
  });

  it('caps allocation and keeps overpayment outside scheduled balances', () => {
    expect(allocation(31, 0, 70)).toEqual({ allocatedVnd: 31, excessVnd: 0, paidVnd: 31 });
    expect(allocation(55, 31, 70)).toEqual({ allocatedVnd: 39, excessVnd: 16, paidVnd: 70 });
    expect(() => allocation(1.5, 0, 70)).toThrow();
  });

  it('recognizes an unambiguous bank reference', () => {
    const ref = 'ALSMP0011223344556677';
    expect(scheduledReference('TRANSFER ' + ref)).toBe(ref);
    expect(scheduledReference('TRANSFER ' + ref + ' ALSMPAAAAAAAAAAAAAAAA')).toBeUndefined();
    expect(containsScheduledReference(ref + ' ALSMPAAAAAAAAAAAAAAAA')).toBe(true);
    expect(scheduledReference(ref + '9')).toBeUndefined();
  });
});
