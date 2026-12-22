import { round2, sameAmount } from './money.util';

describe('money util', () => {
  it('rounds to the kobo', () => {
    expect(round2(53.754)).toBe(53.75);
    expect(round2(0.1 + 0.2)).toBe(0.3);
    expect(round2(1.005)).toBe(1.01);
  });
  it('treats float noise as equal but one kobo as different', () => {
    expect(sameAmount(0.1 + 0.2, 0.3)).toBe(true);
    expect(sameAmount(100.01, 100)).toBe(false);
  });
});
