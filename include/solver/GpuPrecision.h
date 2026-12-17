#pragma once
// GpuPrecision.h
//
// HIP-free, CUDA-free shared header that centralizes numeric storage-format
// decisions for the GPU solvers. This is a PREPARATION refactor: it keeps the
// existing FP32/FP16 toggle semantics but routes every allocation, copy, memset
// and stride through one place so that future (e.g. variable-quantization)
// formats can be added mostly via a new enum value + codec + launcher branch.
//
// This header intentionally avoids any HIP/CUDA identifiers or types. It only
// depends on the portable half-float library used elsewhere in the tree.

#include <cstddef>
#include <cstdint>
#include <cstring>
#include <vector>

#include "include/tools/half-1-12-0.h"

// C-compatible storage-format enum. Extensible: add new values here (and a
// matching codec / launcher branch) to introduce new on-device formats.
enum GpuStorageFormat : int {
    GPU_STORAGE_FP32 = 0,  // 4-byte IEEE-754 single precision
    GPU_STORAGE_FP16 = 1,  // 2-byte IEEE-754 half precision (half_float::half)
};

// Bytes per stored element for a given format.
inline size_t gpuBytesPerElement(GpuStorageFormat fmt) {
    switch (fmt) {
        case GPU_STORAGE_FP16: return sizeof(uint16_t);
        case GPU_STORAGE_FP32:
        default:               return sizeof(float);
    }
}

// Per-buffer-family precision configuration. Every family is currently driven
// by the single existing FP16 toggle, but each entry can later be assigned an
// independent format (e.g. 8-bit reach, 16-bit utilities) without touching the
// allocation/copy call sites again.
struct GpuPrecisionConfig {
    GpuStorageFormat trainable_regrets = GPU_STORAGE_FP32;  // regrets buffer
    GpuStorageFormat trainable_cum     = GPU_STORAGE_FP32;  // cumulative strategy buffer
    GpuStorageFormat reach             = GPU_STORAGE_FP32;  // reach-probability buffers
    GpuStorageFormat utilities         = GPU_STORAGE_FP32;  // per-level utility buffers
    GpuStorageFormat leaf_utilities    = GPU_STORAGE_FP32;  // leaf utility buffer

    // Build a config from the existing FP16 toggle. When use_fp16 is false the
    // FP32 path is byte-for-byte identical to the previous behaviour.
    static GpuPrecisionConfig fromFp16Toggle(bool use_fp16) {
        GpuPrecisionConfig cfg;
        GpuStorageFormat fmt = use_fp16 ? GPU_STORAGE_FP16 : GPU_STORAGE_FP32;
        cfg.trainable_regrets = fmt;
        cfg.trainable_cum = fmt;
        cfg.reach = fmt;
        cfg.utilities = fmt;
        cfg.leaf_utilities = fmt;
        return cfg;
    }

    bool usesFp16() const {
        return trainable_regrets == GPU_STORAGE_FP16 || trainable_cum == GPU_STORAGE_FP16 ||
               reach == GPU_STORAGE_FP16 || utilities == GPU_STORAGE_FP16 ||
               leaf_utilities == GPU_STORAGE_FP16;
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
// hip_copy_to_device. For FP32 this is a straight memcpy-equivalent; for FP16
// each element is rounded through half_float::half.
inline std::vector<uint8_t> gpuHostFloatsToStorage(const float* src, size_t count,
                                                  GpuStorageFormat fmt) {
    std::vector<uint8_t> out(gpuBufferBytes(fmt, count));
    if (count == 0) return out;
    if (fmt == GPU_STORAGE_FP16) {
        uint16_t* dst = reinterpret_cast<uint16_t*>(out.data());
        for (size_t i = 0; i < count; ++i) {
            // half_float::half keeps its IEEE bits private; copy the 2-byte
            // object representation instead of touching the private member.
            half_float::half h(src[i]);
            std::memcpy(&dst[i], reinterpret_cast<const unsigned char*>(&h), sizeof(uint16_t));
        }
    } else {
        float* dst = reinterpret_cast<float*>(out.data());
        for (size_t i = 0; i < count; ++i) {
            dst[i] = src[i];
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
    if (fmt == GPU_STORAGE_FP16) {
        const uint16_t* s = reinterpret_cast<const uint16_t*>(src);
        for (size_t i = 0; i < count; ++i) {
            half_float::half h;
            std::memcpy(&h, reinterpret_cast<const unsigned char*>(&s[i]), sizeof(uint16_t));
            out[i] = static_cast<float>(h);
        }
    } else {
        const float* s = reinterpret_cast<const float*>(src);
        for (size_t i = 0; i < count; ++i) {
            out[i] = s[i];
        }
    }
    return out;
}
