const SCALE = 8;
const SCALE_FACTOR = 10n ** BigInt(SCALE);

export function normalizeDecimalString(value) {
  if (value === null || value === undefined) return '0';
  const str = String(value).trim();
  if (!str) return '0';
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(str);
  if (!match) {
    throw new Error(`Invalid decimal amount: ${str}`);
  }

  const [, sign, whole, fraction = '', exponentText] = match;
  const exponent = Number(exponentText || 0);
  if (!Number.isSafeInteger(exponent)) {
    throw new Error(`Invalid decimal amount: ${str}`);
  }

  const digits = `${whole}${fraction}`;
  const point = whole.length + exponent;
  let magnitude;
  if (point <= 0) {
    magnitude = `0.${'0'.repeat(-point)}${digits}`;
  } else if (point >= digits.length) {
    magnitude = `${digits}${'0'.repeat(point - digits.length)}`;
  } else {
    magnitude = `${digits.slice(0, point)}.${digits.slice(point)}`;
  }

  return sign && /[1-9]/.test(digits) ? `-${magnitude}` : magnitude;
}

export function formatDecimalString(value) {
  return normalizeDecimalString(value);
}

export function toScaledInt(value, scale = SCALE) {
  const str = normalizeDecimalString(value);
  const negative = str.startsWith('-');
  const clean = negative ? str.slice(1) : str;
  const [whole, frac = ''] = clean.split('.');
  const digits = (frac + '0'.repeat(scale)).slice(0, scale);
  const result = BigInt(whole + digits);
  return negative ? -result : result;
}

export function fromScaledInt(value, scale = SCALE) {
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const str = abs.toString().padStart(scale + 1, '0');
  const whole = str.slice(0, -scale);
  const frac = str.slice(-scale).replace(/0+$/, '');
  return `${negative ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`;
}

export function divideScaledInt(value, divisor, scale = SCALE) {
  if (!divisor) return '0';
  const factor = 10n ** BigInt(scale);
  const result = (toScaledInt(value, scale) * factor) / BigInt(divisor);
  return fromScaledInt(result, scale);
}

export { SCALE_FACTOR };
