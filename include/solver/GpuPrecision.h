#pragma once
// GpuPrecision.h
//
// HIP-free, CUDA-free shared header that centralizes numeric storage-format
// decisions for the GPU solvers. It started as a PREPARATION refactor that kept
// the existing FP32/FP16 toggle semantics while routing every allocation, copy,
// memset and stride through one place; it now also defines the portable storage
// formats (FP32 / FP16 / BF16 / FP8-E5M2), their host-side bit-level codecs, and
// a small set of per-buffer-family precision presets.
//
// This header intentionally avoids any HIP/CUDA identifiers or types so that it
// can be included (and unit-checked) from plain host translation units. It only
// depends on the portable half-float library used elsewhere in the tree.

#include <cstddef>
#include <cstdint>
#include <cstring>
#include <string>
#include <vector>

#include "include/tools/half-1-12-0.h"

// C-compatible storage-format enum. Extensible: add new values here (and a
// matching codec / launcher branch) to introduce new on-device formats.
enum GpuStorageFormat : int {
    GPU_STORAGE_FP32     = 0,  // 4-byte IEEE-754 single precision
    GPU_STORAGE_FP16     = 1,  // 2-byte IEEE-754 half precision (half_float::half)
    GPU_STORAGE_BF16     = 2,  // 2-byte bfloat16 (top 16 bits of IEEE-754 float, RNE)
    GPU_STORAGE_FP8_E5M2 = 3,  // 1-byte FP8 E5M2 (1 sign, 5 exp bias 15, 2 mantissa)
};

// Bytes per stored element for a given format.
inline size_t gpuBytesPerElement(GpuStorageFormat fmt) {
    switch (fmt) {
        case GPU_STORAGE_FP16:     return sizeof(uint16_t);
        case GPU_STORAGE_BF16:     return sizeof(uint16_t);
        case GPU_STORAGE_FP8_E5M2: return sizeof(uint8_t);
        case GPU_STORAGE_FP32:
        default:                   return sizeof(float);
    }
}

// Human-readable format name (used in logs / VRAM dashboards / benchmarks).
inline const char* gpuStorageFormatName(GpuStorageFormat fmt) {
    switch (fmt) {
        case GPU_STORAGE_FP32:     return "fp32";
        case GPU_STORAGE_FP16:     return "fp16";
        case GPU_STORAGE_BF16:     return "bf16";
        case GPU_STORAGE_FP8_E5M2: return "fp8_e5m2";
        default:                   return "unknown";
    }
}

// ---------------------------------------------------------------------------
// Portable bit-level codecs.
//
// These are pure host integer helpers with NO HIP/CUDA dependencies. They are
// the reference implementation of the on-device codecs: the device kernels use
// the same algorithms on raw bits, so a host<->device round trip is bit-stable.
// ---------------------------------------------------------------------------

// IEEE-754 float -> bfloat16 bits: keep the top 16 bits, round-to-nearest-even
// on the discarded 16 bits (handles carries into the exponent correctly and
// maps overflow to +/-inf via the natural carry).
inline uint16_t gpuFloatToBf16Bits(float value) {
    uint32_t bits = 0;
    std::memcpy(&bits, &value, sizeof(uint32_t));
    // NaN: keep it NaN (avoid turning NaN into inf via rounding).
    uint32_t exp = (bits >> 23) & 0xFFu;
    uint32_t mant = bits & 0x7FFFFFu;
    if (exp == 0xFFu && mant != 0) {
        return static_cast<uint16_t>((bits >> 16) | 0x0040u);
    }
    // Round-to-nearest-even on the lower 16 bits.
    uint32_t lsb = (bits >> 16) & 1u;
    bits += 0x7FFFu + lsb;
    return static_cast<uint16_t>(bits >> 16);
}

// bfloat16 bits -> IEEE-754 float.
inline float gpuBf16BitsToFloat(uint16_t bf16) {
    uint32_t bits = static_cast<uint32_t>(bf16) << 16;
    float value = 0.0f;
    std::memcpy(&value, &bits, sizeof(float));
    return value;
}

// IEEE-754 float -> FP8 E5M2 bits (1 sign, 5 exponent bias 15, 2 mantissa).
// Round-to-nearest-even; clamps overflow to the finite max (+/-57344.0f) and
// preserves subnormals so tiny reach probabilities do not flush to zero.
inline uint8_t gpuFloatToFp8E5M2Bits(float value) {
    uint32_t bits = 0;
    std::memcpy(&bits, &value, sizeof(uint32_t));
    const uint32_t sign = (bits >> 31) & 1u;
    const uint32_t exp = (bits >> 23) & 0xFFu;
    const uint32_t mant = bits & 0x7FFFFFu;

    // NaN -> canonical NaN (sign preserved).
    if (exp == 0xFFu && mant != 0) {
        return static_cast<uint8_t>((sign << 7) | 0x7Fu);
    }
    // Infinity -> E5M2 infinity.
    if (exp == 0xFFu) {
        return static_cast<uint8_t>((sign << 7) | 0x7Cu);
    }

    // Unbiased exponent for a normal float (exp - 127). E5M2 normal range is
    // [-14, +15] (biased 1..30); the finite max is 57344 = 1.75 * 2^15.
    const int32_t unbiased = static_cast<int32_t>(exp) - 127;

    // Overflow clamp to the finite max (57344 = 1.75 * 2^15).
    if (unbiased > 15 || (unbiased == 15 && mant > 0x600000u)) {
        return static_cast<uint8_t>((sign << 7) | 0x7Bu);
    }

    if (unbiased >= -14) {
        // Normal E5M2 value: exponent bias 15, 2 mantissa bits.
        const uint32_t e5 = static_cast<uint32_t>(unbiased + 15);
        // Take top 2 mantissa bits, round-to-nearest-even on the rest.
        uint32_t m2 = (mant >> 21) & 0x3u;
        const uint32_t rem = mant & 0x1FFFFFu;
        const uint32_t halfway = 0x100000u;
        if (rem > halfway || (rem == halfway && (m2 & 1u))) {
            m2 += 1u;
            if (m2 > 0x3u) {  // mantissa carry into exponent
                m2 = 0u;
                uint32_t e_inc = e5 + 1u;
                if (e_inc >= 31u) {  // rounded up into inf -> clamp to finite max
                    return static_cast<uint8_t>((sign << 7) | 0x7Bu);
                }
                return static_cast<uint8_t>((sign << 7) | (e_inc << 2) | m2);
            }
        }
        return static_cast<uint8_t>((sign << 7) | (e5 << 2) | m2);
    }

    // Subnormal / underflow region (unbiased < -14). Represent as an E5M2
    // subnormal with a fixed exponent of 2^-14 and 2 mantissa bits.
    if (unbiased < -16) {
        return static_cast<uint8_t>(sign << 7);  // rounds to +/-0
    }
    // Full float mantissa with the implicit leading 1, scaled so that the value
    // is m * 2^-14 where m has 3 fractional bits (1.xxx).
    const uint32_t full = mant | 0x800000u;  // 24 bits, value in [1,2)
    const int shift = (-14 - unbiased) + 21; // -> bits to drop to reach 3 frac bits
    uint32_t sub = 0;
    if (shift <= 0) {
        sub = full << (-shift);
    } else {
        sub = full >> shift;
        const uint32_t rem = (shift >= 32) ? 0u : (full & ((1u << shift) - 1u));
        const uint32_t halfway = (shift >= 32) ? 0u : (1u << (shift - 1));
        if (shift < 32 && (rem > halfway || (rem == halfway && (sub & 1u)))) {
            sub += 1u;
        }
    }
    // sub now encodes value = sub * 2^-16 in units of the subnormal LSB; the
    // top 2 bits are the mantissa (0b001..0b011), the value 4 promotes to the
    // smallest normal (2^-14).
    if (sub >= 4u) {
        return static_cast<uint8_t>((sign << 7) | (1u << 2));  // smallest normal 2^-14
    }
    return static_cast<uint8_t>((sign << 7) | (sub & 0x3u));
}

// FP8 E5M2 bits -> IEEE-754 float.
inline float gpuFp8E5M2BitsToFloat(uint8_t fp8) {
    const uint32_t sign = (fp8 >> 7) & 1u;
    const uint32_t e5 = (fp8 >> 2) & 0x1Fu;
    const uint32_t m2 = fp8 & 0x3u;
    float value;
    if (e5 == 0x1Fu) {
        if (m2 != 0) {
            // NaN
            uint32_t bits = (sign << 31) | 0x7F800000u | (m2 << 21);
            std::memcpy(&value, &bits, sizeof(float));
            return value;
        }
        uint32_t bits = (sign << 31) | 0x7F800000u;  // +/- inf
        std::memcpy(&value, &bits, sizeof(float));
        return value;
    }
    if (e5 == 0) {
        // Subnormal: value = (m2/4) * 2^-14.
        value = (static_cast<float>(m2) / 4.0f) * 0.00006103515625f;  // 2^-14
        return sign ? -value : value;
    }
    // Exact power-of-two scaling via raw exponent bits (no libm dependency).
    const int exponent = static_cast<int>(e5) - 15;
    const uint32_t exp_bits = static_cast<uint32_t>(exponent + 127) << 23;
    float scale = 0.0f;
    std::memcpy(&scale, &exp_bits, sizeof(float));
    value = (1.0f + static_cast<float>(m2) / 4.0f) * scale;
    return sign ? -value : value;
}

// Precision preset: a named set of per-buffer-family storage formats.
enum class GpuPrecisionPreset {
    FP32 = 0,          // all families FP32
    BF16 = 1,          // all families BF16 (overflow-safe for huge MTT pots)
    FP16 = 2,          // all families FP16 (legacy toggle behaviour)
    MIXED_COMPACT = 3, // regrets/utilities BF16, cum/reach FP8-E5M2
    FP8_COMPACT = 4,   // regrets/cum/reach FP8-E5M2, utilities/leaf FP16
};

// Preset <-> string helpers. Canonical names: fp32, bf16, fp16, mixed_fp8, fp8.
inline const char* gpuPrecisionPresetName(GpuPrecisionPreset preset) {
    switch (preset) {
        case GpuPrecisionPreset::FP32:          return "fp32";
        case GpuPrecisionPreset::BF16:          return "bf16";
        case GpuPrecisionPreset::FP16:          return "fp16";
        case GpuPrecisionPreset::MIXED_COMPACT: return "mixed_fp8";
        case GpuPrecisionPreset::FP8_COMPACT:   return "fp8";
        default:                                return "fp32";
    }
}

// Parse a preset name. Accepts the canonical names plus a few friendly aliases
// ("mixed", "fp8_e5m2", "half"). Returns false on unknown input.
inline bool gpuParsePrecisionPreset(const std::string& name, GpuPrecisionPreset* out) {
    std::string lower;
    lower.reserve(name.size());
    for (char c : name) {
        lower.push_back(static_cast<char>(c >= 'A' && c <= 'Z' ? c - 'A' + 'a' : c));
    }
    if (lower == "fp32" || lower == "float" || lower == "float32") {
        if (out) *out = GpuPrecisionPreset::FP32;
        return true;
    }
    if (lower == "bf16" || lower == "bfloat16") {
        if (out) *out = GpuPrecisionPreset::BF16;
        return true;
    }
    if (lower == "fp16" || lower == "half" || lower == "float16") {
        if (out) *out = GpuPrecisionPreset::FP16;
        return true;
    }
    if (lower == "mixed_fp8" || lower == "mixed" || lower == "mixedfp8") {
        if (out) *out = GpuPrecisionPreset::MIXED_COMPACT;
        return true;
    }
    if (lower == "fp8" || lower == "fp8_e5m2" || lower == "e5m2") {
        if (out) *out = GpuPrecisionPreset::FP8_COMPACT;
        return true;
    }
    return false;
}

// Per-buffer-family precision configuration. Every family can be assigned an
// independent format (e.g. 8-bit reach, 16-bit utilities) without touching the
// allocation/copy call sites.
struct GpuPrecisionConfig {
    GpuPrecisionPreset preset = GpuPrecisionPreset::FP32;  // active named preset
    GpuStorageFormat trainable_regrets = GPU_STORAGE_FP32;  // regrets buffer
    GpuStorageFormat trainable_cum     = GPU_STORAGE_FP32;  // cumulative strategy buffer
    GpuStorageFormat reach             = GPU_STORAGE_FP32;  // reach-probability buffers
    GpuStorageFormat utilities         = GPU_STORAGE_FP32;  // per-level utility buffers
    GpuStorageFormat leaf_utilities    = GPU_STORAGE_FP32;  // leaf utility buffer

    // Build a config from the existing FP16 toggle. When use_fp16 is false the
    // FP32 path is byte-for-byte identical to the previous behaviour.
    static GpuPrecisionConfig fromFp16Toggle(bool use_fp16) {
        GpuPrecisionConfig cfg;
        cfg.preset = use_fp16 ? GpuPrecisionPreset::FP16 : GpuPrecisionPreset::FP32;
        GpuStorageFormat fmt = use_fp16 ? GPU_STORAGE_FP16 : GPU_STORAGE_FP32;
        cfg.trainable_regrets = fmt;
        cfg.trainable_cum = fmt;
        cfg.reach = fmt;
        cfg.utilities = fmt;
        cfg.leaf_utilities = fmt;
        return cfg;
    }

    // Build a config from a named preset.
    static GpuPrecisionConfig fromPreset(GpuPrecisionPreset preset) {
        GpuPrecisionConfig cfg;
        cfg.preset = preset;
        switch (preset) {
            case GpuPrecisionPreset::BF16:
                cfg.trainable_regrets = GPU_STORAGE_BF16;
                cfg.trainable_cum = GPU_STORAGE_BF16;
                cfg.reach = GPU_STORAGE_BF16;
                cfg.utilities = GPU_STORAGE_BF16;
                cfg.leaf_utilities = GPU_STORAGE_BF16;
                break;
            case GpuPrecisionPreset::FP16:
                cfg = fromFp16Toggle(true);
                break;
            case GpuPrecisionPreset::MIXED_COMPACT:
                cfg.trainable_regrets = GPU_STORAGE_BF16;
                cfg.trainable_cum = GPU_STORAGE_FP8_E5M2;
                cfg.reach = GPU_STORAGE_FP8_E5M2;
                cfg.utilities = GPU_STORAGE_BF16;
                cfg.leaf_utilities = GPU_STORAGE_BF16;
                break;
            case GpuPrecisionPreset::FP8_COMPACT:
                cfg.trainable_regrets = GPU_STORAGE_FP8_E5M2;
                cfg.trainable_cum = GPU_STORAGE_FP8_E5M2;
                cfg.reach = GPU_STORAGE_FP8_E5M2;
                cfg.utilities = GPU_STORAGE_FP16;
                cfg.leaf_utilities = GPU_STORAGE_FP16;
                break;
            case GpuPrecisionPreset::FP32:
            default:
                cfg = fromFp16Toggle(false);
                break;
        }
        return cfg;
    }

    bool usesFp16() const {
        return trainable_regrets == GPU_STORAGE_FP16 || trainable_cum == GPU_STORAGE_FP16 ||
               reach == GPU_STORAGE_FP16 || utilities == GPU_STORAGE_FP16 ||
               leaf_utilities == GPU_STORAGE_FP16;
    }

    bool allFp32() const {
        return trainable_regrets == GPU_STORAGE_FP32 && trainable_cum == GPU_STORAGE_FP32 &&
               reach == GPU_STORAGE_FP32 && utilities == GPU_STORAGE_FP32 &&
               leaf_utilities == GPU_STORAGE_FP32;
    }
};

// Total bytes for `count` elements of the given format.
inline size_t gpuBufferBytes(GpuStorageFormat fmt, size_t count) {
    return count * gpuBytesPerElement(fmt);
}

// Bytes for one row of `row_len` elements.
inline size_t gpuRowStrideBytes(GpuStorageFormat fmt, size_t row_len) {
    return gpuBufferBytes(fmt, row_len);
}

// Convert a host float vector (or a contiguous slice) into the on-device
// storage byte layout for `fmt`. Returns a byte buffer suitable for
// hip_copy_to_device. FP32 is a straight copy; FP16 rounds through
// half_float::half; BF16 and FP8-E5M2 use the portable bit codecs above.
inline std::vector<uint8_t> gpuHostFloatsToStorage(const float* src, size_t count,
                                                  GpuStorageFormat fmt) {
    std::vector<uint8_t> out(gpuBufferBytes(fmt, count));
    if (count == 0) return out;
    switch (fmt) {
        case GPU_STORAGE_FP16: {
            uint16_t* dst = reinterpret_cast<uint16_t*>(out.data());
            for (size_t i = 0; i < count; ++i) {
                // half_float::half keeps its IEEE bits private; copy the 2-byte
                // object representation instead of touching the private member.
                half_float::half h(src[i]);
                std::memcpy(&dst[i], reinterpret_cast<const unsigned char*>(&h), sizeof(uint16_t));
            }
            break;
        }
        case GPU_STORAGE_BF16: {
            uint16_t* dst = reinterpret_cast<uint16_t*>(out.data());
            for (size_t i = 0; i < count; ++i) {
                dst[i] = gpuFloatToBf16Bits(src[i]);
            }
            break;
        }
        case GPU_STORAGE_FP8_E5M2: {
            for (size_t i = 0; i < count; ++i) {
                out[i] = gpuFloatToFp8E5M2Bits(src[i]);
            }
            break;
        }
        case GPU_STORAGE_FP32:
        default: {
            std::memcpy(out.data(), src, count * sizeof(float));
            break;
        }
    }
    return out;
}

inline std::vector<uint8_t> gpuHostFloatsToStorage(const std::vector<float>& src,
                                                  GpuStorageFormat fmt) {
    return gpuHostFloatsToStorage(src.data(), src.size(), fmt);
}

// Convert storage bytes (as copied from the device) back into host floats.
inline std::vector<float> gpuStorageToHostFloats(const uint8_t* src, size_t count,
                                                 GpuStorageFormat fmt) {
    std::vector<float> out(count);
    if (count == 0) return out;
    switch (fmt) {
        case GPU_STORAGE_FP16: {
            const uint16_t* s = reinterpret_cast<const uint16_t*>(src);
            for (size_t i = 0; i < count; ++i) {
                half_float::half h;
                std::memcpy(&h, reinterpret_cast<const unsigned char*>(&s[i]), sizeof(uint16_t));
                out[i] = static_cast<float>(h);
            }
            break;
        }
        case GPU_STORAGE_BF16: {
            const uint16_t* s = reinterpret_cast<const uint16_t*>(src);
            for (size_t i = 0; i < count; ++i) {
                out[i] = gpuBf16BitsToFloat(s[i]);
            }
            break;
        }
        case GPU_STORAGE_FP8_E5M2: {
            for (size_t i = 0; i < count; ++i) {
                out[i] = gpuFp8E5M2BitsToFloat(src[i]);
            }
            break;
        }
        case GPU_STORAGE_FP32:
        default: {
            std::memcpy(out.data(), src, count * sizeof(float));
            break;
        }
    }
    return out;
}

// ---------------------------------------------------------------------------
// Host-only round-trip self-check.
//
// Header-only, dependency-free sanity check for the BF16 / FP8-E5M2 / FP16
// codecs (plus format sizes and preset mappings). Returns true when every
// invariant holds. Intended to be called by a later lightweight test script or
// a small host TU; it never touches HIP/CUDA.
// ---------------------------------------------------------------------------
inline bool gpuPrecisionSelfCheck(std::string* error_out = nullptr) {
    auto fail = [&](const char* msg) -> bool {
        if (error_out) *error_out = msg;
        return false;
    };

    // Byte widths.
    if (gpuBytesPerElement(GPU_STORAGE_FP32) != 4) return fail("fp32 width");
    if (gpuBytesPerElement(GPU_STORAGE_FP16) != 2) return fail("fp16 width");
    if (gpuBytesPerElement(GPU_STORAGE_BF16) != 2) return fail("bf16 width");
    if (gpuBytesPerElement(GPU_STORAGE_FP8_E5M2) != 1) return fail("fp8 width");

    // BF16: exact for values representable with 8 mantissa bits, and it must
    // NOT overflow for large MTT pots that break FP16 (>65504).
    {
        const float exact = 1.5f;
        if (gpuBf16BitsToFloat(gpuFloatToBf16Bits(exact)) != exact) return fail("bf16 exact");
        const float big = 100000.0f;  // 100k chip pot: overflows FP16, fine in BF16
        float rt = gpuBf16BitsToFloat(gpuFloatToBf16Bits(big));
        if (!(rt > 65504.0f)) return fail("bf16 big-pot overflow");
        if (rt < 99000.0f || rt > 101000.0f) return fail("bf16 big-pot accuracy");
        // RNE tie: 1.0f + 2^-8 is exactly halfway between BF16 neighbors.
        const float tie = 1.0f + 0.00390625f;
        float tie_rt = gpuBf16BitsToFloat(gpuFloatToBf16Bits(tie));
        if (tie_rt != 1.0f) return fail("bf16 rne tie");
    }

    // FP8 E5M2: finite max clamps to 57344, subnormals preserved.
    {
        const float maxf = gpuFp8E5M2BitsToFloat(gpuFloatToFp8E5M2Bits(1.0e9f));
        if (!(maxf > 57000.0f && maxf <= 57344.0f)) return fail("fp8 max clamp");
        const float maxf_neg = gpuFp8E5M2BitsToFloat(gpuFloatToFp8E5M2Bits(-1.0e9f));
        if (!(maxf_neg < -57000.0f && maxf_neg >= -57344.0f)) return fail("fp8 neg max clamp");
        // A tiny reach probability (~4.6e-4) must survive (not flush to zero).
        const float tiny = 4.6e-4f;
        const float tiny_rt = gpuFp8E5M2BitsToFloat(gpuFloatToFp8E5M2Bits(tiny));
        if (tiny_rt == 0.0f) return fail("fp8 subnormal flush");
        if (tiny_rt < 3.0e-4f || tiny_rt > 6.0e-4f) return fail("fp8 subnormal accuracy");
        // Exactly representable values round-trip.
        const float one = 1.0f;
        if (gpuFp8E5M2BitsToFloat(gpuFloatToFp8E5M2Bits(one)) != one) return fail("fp8 one");
        const float half = 0.5f;
        if (gpuFp8E5M2BitsToFloat(gpuFloatToFp8E5M2Bits(half)) != half) return fail("fp8 half");
        // Sign is preserved.
        if (!(gpuFp8E5M2BitsToFloat(gpuFloatToFp8E5M2Bits(-2.0f)) < 0.0f)) return fail("fp8 sign");
    }

    // Preset mappings.
    {
        GpuPrecisionConfig fp32 = GpuPrecisionConfig::fromPreset(GpuPrecisionPreset::FP32);
        if (!fp32.allFp32()) return fail("preset fp32");
        GpuPrecisionConfig bf16 = GpuPrecisionConfig::fromPreset(GpuPrecisionPreset::BF16);
        if (bf16.trainable_regrets != GPU_STORAGE_BF16 || bf16.leaf_utilities != GPU_STORAGE_BF16)
            return fail("preset bf16");
        GpuPrecisionConfig mixed = GpuPrecisionConfig::fromPreset(GpuPrecisionPreset::MIXED_COMPACT);
        if (mixed.trainable_regrets != GPU_STORAGE_BF16 ||
            mixed.trainable_cum != GPU_STORAGE_FP8_E5M2 ||
            mixed.reach != GPU_STORAGE_FP8_E5M2 ||
            mixed.utilities != GPU_STORAGE_BF16 ||
            mixed.leaf_utilities != GPU_STORAGE_BF16)
            return fail("preset mixed");
        GpuPrecisionConfig fp8 = GpuPrecisionConfig::fromPreset(GpuPrecisionPreset::FP8_COMPACT);
        if (fp8.trainable_regrets != GPU_STORAGE_FP8_E5M2 ||
            fp8.utilities != GPU_STORAGE_FP16 ||
            fp8.leaf_utilities != GPU_STORAGE_FP16)
            return fail("preset fp8");
        // Backward-compatible toggle.
        if (GpuPrecisionConfig::fromFp16Toggle(true).trainable_regrets != GPU_STORAGE_FP16)
            return fail("toggle true");
        if (!GpuPrecisionConfig::fromFp16Toggle(false).allFp32())
            return fail("toggle false");
    }

    // Parser round-trip.
    {
        GpuPrecisionPreset p;
        if (!gpuParsePrecisionPreset("mixed_fp8", &p) || p != GpuPrecisionPreset::MIXED_COMPACT)
            return fail("parse mixed_fp8");
        if (!gpuParsePrecisionPreset("fp8", &p) || p != GpuPrecisionPreset::FP8_COMPACT)
            return fail("parse fp8");
        if (!gpuParsePrecisionPreset("bf16", &p) || p != GpuPrecisionPreset::BF16)
            return fail("parse bf16");
        if (gpuParsePrecisionPreset("bogus", &p)) return fail("parse bogus accepted");
    }

    if (error_out) error_out->clear();
    return true;
}
