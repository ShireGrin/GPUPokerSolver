#pragma once
#include <hip/hip_runtime_api.h>   // for hipStream_t
#include <cstddef>
#include <cstdint>
#include "GpuTypes.h"
#include "GpuPrecision.h"

#ifdef __cplusplus
extern "C" {
#endif

    bool hip_initialize_device(int device);

    // M0: multi-GPU detection helpers. C-compatible ABI only (no std::string).
    // Returns the number of HIP devices visible to the runtime, or a negative
    // value on error.
    int hip_get_device_count();
    // Fills the caller-provided buffers with device metadata. Buffer lengths
    // are in/out (name_len/arch_len are capacity on input). Returns false on
    // error or invalid device_index.
    bool hip_get_device_info(int device_index, char* name, size_t name_len,
                             char* gcn_arch, size_t arch_len, size_t* vram_bytes);
    // Queries the live free/total device memory (in bytes) of device_index via
    // hipMemGetInfo, temporarily selecting the requested device and restoring
    // the previously active device afterwards where feasible. Returns false on
    // a null out-pointer, an invalid device_index, or any HIP error.
    bool hip_get_device_mem_info(int device_index, size_t* free_bytes, size_t* total_bytes);

    void* hip_allocate_device(size_t size, int device);
    void hip_free_device(void* ptr, int device);
    void hip_copy_to_device(void* dst, const void* src, size_t size, int device);
    void hip_copy_to_host(void* dst, const void* src, size_t size, int device);
    void hip_memset_device(void* ptr, int value, size_t size, int device);

    // M2a: device-aware host-orchestration helpers. Synchronise the given
    // device's stream (nullptr == legacy default stream) and allocate/free
    // page-locked host staging buffers. No peer-copy is used anywhere.
    void hip_sync_stream(hipStream_t stream, int device);
    void* hip_allocate_pinned_host(size_t size);
    void hip_free_pinned_host(void* ptr);

    // Per-buffer-family precision launchers. Each argument buffer family is
    // decoded independently with the matching on-device codec, so a buffer may
    // be FP32 / FP16 / BF16 / FP8-E5M2 while its neighbours use other formats.
    // Only the format tuples emitted by the supported GpuPrecisionPreset values
    // (fp32 / bf16 / fp16 / mixed_fp8 / fp8) are instantiated; passing any other
    // tuple prints a diagnostic and skips the launch (no silent miscompute).

    void hip_launch_forward_pass(
        const GpuState* states, int num_states, int level_start, int level_count, int next_level_start,
        void* regrets, const void* cum_strategies, const void* reach_probs_in, void* reach_probs_out,
        int range1_size, int range2_size,
        GpuStorageFormat regrets_fmt, GpuStorageFormat cum_fmt, GpuStorageFormat reach_fmt,
        const GpuRangeCard* range_cards_0, const GpuRangeCard* range_cards_1,
        const uint8_t* locked, hipStream_t stream);

    // Extended forward pass for 3-phase turn-chunked flop execution: when
    // `turn_chance_reach != nullptr`, CHANCE nodes copy their reach row into
    // `turn_chance_reach[state.child_start_idx]` instead of expanding children.
    void hip_launch_forward_pass_ex(
        const GpuState* states, int num_states, int level_start, int level_count, int next_level_start,
        void* regrets, const void* cum_strategies, const void* reach_probs_in, void* reach_probs_out,
        int range1_size, int range2_size,
        GpuStorageFormat regrets_fmt, GpuStorageFormat cum_fmt, GpuStorageFormat reach_fmt,
        const GpuRangeCard* range_cards_0, const GpuRangeCard* range_cards_1,
        const uint8_t* locked, void* turn_chance_reach, hipStream_t stream);

    void hip_launch_backward_pass(
        const GpuState* states, int num_states, int level_start, int level_count,
        void* regrets, void* cum_strategies,
        const void* reach_probs, const void* leaf_utilities, const void* utilities_in, void* utilities_out, int next_level_start,
        int range1_size, int range2_size,
        const GpuRangeCard* range_cards_0, const GpuRangeCard* range_cards_1,
        const float* dcfr_coeffs,
        GpuStorageFormat regrets_fmt, GpuStorageFormat cum_fmt, GpuStorageFormat reach_fmt,
        GpuStorageFormat util_fmt, GpuStorageFormat leaf_fmt,
        const uint8_t* locked, hipStream_t stream);

    // Extended backward pass for 3-phase turn-chunked flop execution: when
    // `turn_chance_util != nullptr`, CHANCE nodes read their summed FP32
    // utility directly from `turn_chance_util[state.child_start_idx]`.
    void hip_launch_backward_pass_ex(
        const GpuState* states, int num_states, int level_start, int level_count,
        void* regrets, void* cum_strategies,
        const void* reach_probs, const void* leaf_utilities, const void* utilities_in, void* utilities_out, int next_level_start,
        int range1_size, int range2_size,
        const GpuRangeCard* range_cards_0, const GpuRangeCard* range_cards_1,
        const float* dcfr_coeffs,
        GpuStorageFormat regrets_fmt, GpuStorageFormat cum_fmt, GpuStorageFormat reach_fmt,
        GpuStorageFormat util_fmt, GpuStorageFormat leaf_fmt,
        const uint8_t* locked, const float* turn_chance_util, hipStream_t stream);

    // Seed Level-0 reach probabilities for one turn chunk from captured flop
    // CHANCE reach rows (applying 1/(valid_turn_count - 2) scaling & blockers).
    void hip_launch_seed_turn_chunk_reach(
        const GpuState* states, int chunk_l0_start,
        const TurnChunkSpan* spans, int span_count,
        const void* turn_chance_reach, void* reach_probs_out,
        int range1_size, int range2_size,
        const GpuRangeCard* range_cards_0, const GpuRangeCard* range_cards_1,
        GpuStorageFormat reach_fmt, hipStream_t stream);

    // Deterministically accumulate one turn chunk's Level-0 utilities into the
    // FP32 flop CHANCE utility buffer (one block per span, zero atomics).
    void hip_launch_accum_turn_chunk_util(
        const GpuState* states, int chunk_l0_start,
        const TurnChunkSpan* spans, int span_count,
        const void* leaf_utilities, const void* utilities_in,
        float* turn_chance_util,
        int range1_size, int range2_size,
        const GpuRangeCard* range_cards_0, const GpuRangeCard* range_cards_1,
        GpuStorageFormat util_fmt, GpuStorageFormat leaf_fmt, hipStream_t stream);

    void hip_launch_showdown_pass(
        const GpuState* states, int n_sd,
        const ShowdownPrecalc* showdowns, const GpuShowdownComb* combs,
        const void* reach_probs, void* leaf_utilities,
        int range1_size, int range2_size,
        float win_payoff, float lose_payoff, int level_start,
        GpuStorageFormat reach_fmt, GpuStorageFormat leaf_fmt, hipStream_t stream
    );

    void hip_launch_terminal_pass(
        const GpuState* states, int num_states, int level_count, int level_start,
        const void* reach_probs, void* leaf_utilities,
        int range1_size, int range2_size,
        const GpuRangeCard* range_cards_0, const GpuRangeCard* range_cards_1,
        const int* p0_to_p1_map, const int* p1_to_p0_map,
        GpuStorageFormat reach_fmt, GpuStorageFormat leaf_fmt, hipStream_t stream
    );

    // Human-readable diagnostic helper for an unsupported format tuple (used by
    // the launchers; safe to call from host code). Writes a short message into
    // `buf` and returns it.
    const char* hip_describe_unsupported_formats(
        const char* launcher, GpuStorageFormat f0, GpuStorageFormat f1,
        GpuStorageFormat f2, GpuStorageFormat f3, GpuStorageFormat f4,
        char* buf, size_t buf_len);

#ifdef __cplusplus
}
#endif
