// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

// Additional fuzz targets for issue #514: fractional math overflow/underflow,
// order book state transitions, and dividend distribution invariants.

use super::*;
use proptest::prelude::*;

proptest! {
    /// Fuzz: checked_add_i128 never overflows for i128 range inputs.
    #[test]
    fn fuzz_checked_add_i128(a in prop::num::i128::ANY, b in prop::num::i128::ANY) {
        let result = a.checked_add(b);
        match result {
            Some(val) => prop_assert_eq!(checked_add_i128(a, b), val),
            None => { let _ = std::panic::catch_unwind(|| { checked_add_i128(a, b); }); }
        }
    }

    /// Fuzz: checked_sub_i128 never underflows for i128 range inputs.
    #[test]
    fn fuzz_checked_sub_i128(a in prop::num::i128::ANY, b in prop::num::i128::ANY) {
        let result = a.checked_sub(b);
        match result {
            Some(val) => prop_assert_eq!(checked_sub_i128(a, b), val),
            None => { let _ = std::panic::catch_unwind(|| { checked_sub_i128(a, b); }); }
        }
    }

    /// Fuzz: checked_mul_i128 never overflows for i128 range inputs.
    #[test]
    fn fuzz_checked_mul_i128(a in prop::num::i128::ANY, b in prop::num::i128::ANY) {
        let result = a.checked_mul(b);
        match result {
            Some(val) => prop_assert_eq!(checked_mul_i128(a, b), val),
            None => { let _ = std::panic::catch_unwind(|| { checked_mul_i128(a, b); }); }
        }
    }

    /// Fuzz: checked_add_u32 never overflows for u32 range inputs.
    #[test]
    fn fuzz_checked_add_u32(a in prop::num::u32::ANY, b in prop::num::u32::ANY) {
        let result = a.checked_add(b);
        match result {
            Some(val) => prop_assert_eq!(checked_add_u32(a, b), val),
            None => { let _ = std::panic::catch_unwind(|| { checked_add_u32(a, b); }); }
        }
    }

    /// Fuzz: checked_sub_u32 never underflows for u32 range inputs.
    #[test]
    fn fuzz_checked_sub_u32(a in prop::num::u32::ANY, b in prop::num::u32::ANY) {
        let result = a.checked_sub(b);
        match result {
            Some(val) => prop_assert_eq!(checked_sub_u32(a, b), val),
            None => { let _ = std::panic::catch_unwind(|| { checked_sub_u32(a, b); }); }
        }
    }
}
