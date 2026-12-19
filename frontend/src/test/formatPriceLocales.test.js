import { describe, it, expect, afterEach } from 'vitest';
import i18n from 'i18next';
import { formatPrice } from '../utils/feeCalculator';
import { getActiveLanguage, formatLocalNumber } from '../utils/i18nFormatters';

const originalLanguage = i18n.language;
const originalResolvedLanguage = i18n.resolvedLanguage;

function setActiveLanguage(language) {
  i18n.language = language;
  i18n.resolvedLanguage = language;
}

describe('formatPrice locale-aware formatting (#1209)', () => {
  afterEach(() => {
    i18n.language = originalLanguage;
    i18n.resolvedLanguage = originalResolvedLanguage;
  });

  it('formats XLM prices for English', () => {
    expect(formatPrice(10_000_000, 'en')).toBe('1.00');
    expect(formatPrice(50_000_000_000, 'en')).toBe('5,000.00');
    expect(formatPrice(123_456_789, 'en')).toBe('12.3456789');
  });

  it('formats XLM prices for German', () => {
    expect(formatPrice(10_000_000, 'de')).toBe('1,00');
    expect(formatPrice(50_000_000_000, 'de')).toBe('5.000,00');
    expect(formatPrice(123_456_789, 'de')).toBe('12,3456789');
  });

  it('formats XLM prices for French', () => {
    expect(formatPrice(10_000_000, 'fr')).toBe('1,00');
    expect(formatPrice(50_000_000_000, 'fr')).toBe('5\u202f000,00');
    expect(formatPrice(123_456_789, 'fr')).toBe('12,3456789');
  });

  it('formats XLM prices for Spanish', () => {
    expect(formatPrice(10_000_000, 'es')).toBe('1,00');
    expect(formatPrice(50_000_000_000, 'es')).toBe('5000,00');
  });

  it('defaults to the application selected language instead of the browser locale', () => {
    setActiveLanguage('de');
    expect(getActiveLanguage()).toBe('de');
    expect(formatPrice(10_000_000)).toBe('1,00');
    expect(formatPrice(null)).toBe('0,00');

    setActiveLanguage('fr');
    expect(formatPrice(10_000_000)).toBe('1,00');
    expect(formatPrice(100_000_000)).toBe('10,00');
  });

  it('returns a localized zero for null and undefined values', () => {
    expect(formatPrice(null, 'en')).toBe('0.00');
    expect(formatPrice(undefined, 'de')).toBe('0,00');
    expect(formatPrice(0, 'en')).toBe('0.00');
  });

  it('agrees with formatLocalNumber used by i18nFormatters', () => {
    const opts = { minimumFractionDigits: 2, maximumFractionDigits: 7 };
    expect(formatPrice(777_777_777, 'de')).toBe(
      formatLocalNumber(777_777_777 / 10_000_000, 'de', opts),
    );
  });
});
