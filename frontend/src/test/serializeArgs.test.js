import { describe, it, expect } from 'vitest';
import { nativeToScVal } from '@stellar/stellar-sdk';
import { serializeArgs } from '../hooks/useSoroban';

describe('serializeArgs — deterministic Soroban argument serialization (#1268)', () => {
  it('handles nullish and empty argument lists cleanly', () => {
    expect(serializeArgs(undefined)).toBe('');
    expect(serializeArgs(null)).toBe('');
    expect(serializeArgs([])).toBe('[]');
    expect(serializeArgs([])).not.toBe(serializeArgs(['']));
  });

  it('serializes BigInt values deterministically without colliding with numbers, strings, or other BigInts', () => {
    expect(serializeArgs([1n])).toBe(serializeArgs([1n]));
    expect(serializeArgs([1n])).not.toBe(serializeArgs([2n]));
    expect(serializeArgs([-1n])).not.toBe(serializeArgs([1n]));
    expect(serializeArgs([9007199254740992n])).not.toBe(serializeArgs([9007199254740993n]));

    // Cross-type collision checks
    expect(serializeArgs([1n])).not.toBe(serializeArgs([1]));
    expect(serializeArgs([1n])).not.toBe(serializeArgs(['1']));
    expect(serializeArgs([1n])).not.toBe(serializeArgs([['bigint', '1']]));
    expect(serializeArgs([1n])).not.toBe(serializeArgs([{ bigint: '1' }]));
  });

  it('prevents collisions between distinct objects containing BigInt fields', () => {
    const first = serializeArgs([{ amount: 100n, asset: 'XLM' }]);
    const second = serializeArgs([{ amount: 200n, asset: 'XLM' }]);
    const numberVersion = serializeArgs([{ amount: 100, asset: 'XLM' }]);
    const reorderedKeys = serializeArgs([{ asset: 'XLM', amount: 100n }]);

    expect(first).not.toBe(second);
    expect(first).not.toBe(numberVersion);
    expect(first).toBe(reorderedKeys);
  });

  it('serializes real Soroban ScVal objects via base64 XDR deterministically without collisions', () => {
    const valOne = nativeToScVal(100n, { type: 'i128' });
    const valOneCopy = nativeToScVal(100n, { type: 'i128' });
    const valTwo = nativeToScVal(200n, { type: 'i128' });
    const symA = nativeToScVal('transfer', { type: 'symbol' });
    const symB = nativeToScVal('approve', { type: 'symbol' });

    expect(serializeArgs([valOne])).toBe(serializeArgs([valOneCopy]));
    expect(serializeArgs([valOne])).not.toBe(serializeArgs([valTwo]));
    expect(serializeArgs([symA])).not.toBe(serializeArgs([symB]));

    // Plain string containing the same base64 XDR must not collide with an ScVal
    expect(serializeArgs([valOne])).not.toBe(serializeArgs([valOne.toXDR('base64')]));

    // Nested ScVal inside plain objects and arrays
    expect(serializeArgs([{ amount: valOne }])).not.toBe(serializeArgs([{ amount: valTwo }]));
    expect(serializeArgs([[valOne]])).toBe(serializeArgs([[valOneCopy]]));
  });

  it('prevents collisions between distinct plain objects, arrays, bytes, and boundary values', () => {
    expect(serializeArgs([{ a: 1 }])).not.toBe(serializeArgs([{ b: 1 }]));
    expect(serializeArgs([{ a: 1 }])).not.toBe(serializeArgs([{ a: 2 }]));
    expect(serializeArgs([{ a: undefined }])).not.toBe(serializeArgs([{}]));
    expect(serializeArgs([null])).not.toBe(serializeArgs([undefined]));
    expect(serializeArgs(['a,b'])).not.toBe(serializeArgs(['a', 'b']));
    expect(serializeArgs([new Uint8Array([1, 2])])).not.toBe(
      serializeArgs([new Uint8Array([1, 3])]),
    );
    expect(serializeArgs([new Uint8Array([1, 2])])).not.toBe(serializeArgs([[1, 2]]));

    // Null-prototype objects and shared non-circular references work deterministically
    const nullProto = Object.assign(Object.create(null), { b: 2n, a: 1n });
    expect(serializeArgs([nullProto])).toBe(serializeArgs([{ a: 1n, b: 2n }]));

    const shared = { id: 42n };
    expect(serializeArgs([shared, shared])).toBe(serializeArgs([{ id: 42n }, { id: 42n }]));
  });

  it('fails loudly with TypeError on unsupported types, circular references, and broken XDR objects', () => {
    expect(() => serializeArgs('not-an-array')).toThrow(TypeError);
    expect(() => serializeArgs([() => {}])).toThrow(TypeError);
    expect(() => serializeArgs([Symbol('token')])).toThrow(TypeError);
    expect(() => serializeArgs([Number.NaN])).toThrow(TypeError);
    expect(() => serializeArgs([Number.POSITIVE_INFINITY])).toThrow(TypeError);
    expect(() => serializeArgs([Number.NEGATIVE_INFINITY])).toThrow(TypeError);
    expect(() => serializeArgs([new Map([['a', 1]])])).toThrow(TypeError);
    expect(() => serializeArgs([new Set([1, 2])])).toThrow(TypeError);
    expect(() => serializeArgs([/regex/])).toThrow(TypeError);
    expect(() => serializeArgs([new Date(0)])).toThrow(TypeError);

    class CustomArg {
      constructor(id) {
        this.id = id;
      }
    }
    expect(() => serializeArgs([new CustomArg(1)])).toThrow(TypeError);

    const circular = { name: 'loop' };
    circular.self = circular;
    expect(() => serializeArgs([circular])).toThrow(TypeError);

    const symbolKeyed = { [Symbol('k')]: 1 };
    expect(() => serializeArgs([symbolKeyed])).toThrow(TypeError);

    const brokenXdr = {
      toXDR() {
        throw new Error('corrupt xdr');
      },
    };
    expect(() => serializeArgs([brokenXdr])).toThrow(TypeError);

    const emptyXdr = {
      toXDR() {
        return '';
      },
    };
    expect(() => serializeArgs([emptyXdr])).toThrow(TypeError);
  });
});
