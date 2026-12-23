import { BmsSanitizerService } from '../src/modules/validation/application/bms-sanitizer.service';

describe('BmsSanitizerService phone masking', () => {
  const sanitizer = new BmsSanitizerService({ redactDetailed: (c: string) => ({ content: c, redactionCount: 0 }) } as never);

  it.each(['415-555-0199', '(415) 555 0199', '+1 415 555 0199', '+14155550199'])('masks the phone number %s', (phone) => {
    expect(sanitizer.maskPii(`call ${phone} now`)).toBe('call ***PHONE_MASKED*** now');
  });

  it.each(['setLitNumbers("0123456789");', 'PIC 9(10) VALUE 1234567890.', 'long max = 4294967295;'])(
    'leaves a bare ten-digit literal in code alone: %s',
    (code) => {
      expect(sanitizer.maskPii(code)).toBe(code);
    },
  );
});
