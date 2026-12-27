// Inherited methods dumps, get_strategy, get_evs, get_trainable from PCfrSolver are used directly.

#include <hip/hip_runtime.h>
#include <hip/hip_fp16.h>
#include <include/solver/GpuTypes.h>
#include <include/solver/GpuPrecision.h>
#include <include/solver/HipSymbols.h>
#include <cstdio>
#include <cstring>
#include <iostream>
#include <cmath>

#define BLOCK_SIZE 128

// ----------------------------------------------------------------------------
// TURN-CHUNK BOUNDARY DEVICE BUFFERS (Part 2a)
//
// d_turn_chance_reach holds the CHANCE-node reach captured for one turn-card
// chunk; d_turn_chance_util accumulates the matching CHANCE utilities. Both use
// the caller-selected storage format (ReachFmt / UtilFmt) so the boundary
// buffers stay consistent with the surrounding forward/backward passes.
// ----------------------------------------------------------------------------
__device__ void* d_turn_chance_reach = nullptr;
__device__ void* d_turn_chance_util = nullptr;


__device__ inline bool is_locked(const uint8_t* locked_bits, int idx) {
    return (locked_bits[idx >> 3] >> (idx & 7)) & 1;
}

// ----------------------------------------------------------------------------
// FORMAT-TAG DEVICE CODECS
//
// Every stored element is decoded/encoded through a GpuFmtTag<Format>
// specialization. The algorithms mirror the host-side reference codecs in
// GpuPrecision.h exactly (BF16 = top 16 bits of the float with round-to-nearest-
// even; FP8-E5M2 = 1/5/2 fields with subnormal preservation and a finite-max
// clamp), so host<->device round trips are bit-stable. Everything is portable
// integer bit manipulation: NO arch-specific FP8/BF16 hardware intrinsics, so
// it compiles on every ROCm target.
// ----------------------------------------------------------------------------

template<GpuStorageFormat Fmt>
struct GpuFmtTag;

// --- FP32 -------------------------------------------------------------------
template<>
struct GpuFmtTag<GPU_STORAGE_FP32> {
    typedef float ElemT;
    __device__ static inline float load(const void* base, int idx) {
        return ((const float*)base)[idx];
    }
    __device__ static inline void store(void* base, int idx, float v) {
        ((float*)base)[idx] = v;
    }
};

// --- FP16 (IEEE-754 binary16) ----------------------------------------------
template<>
struct GpuFmtTag<GPU_STORAGE_FP16> {
    typedef uint16_t ElemT;
    __device__ static inline float load(const void* base, int idx) {
        return __half2float(((const __half*)base)[idx]);
    }
    __device__ static inline void store(void* base, int idx, float v) {
        ((__half*)base)[idx] = __float2half(v);
    }
};

// --- BF16 (bfloat16: top 16 bits of IEEE-754 float, round-to-nearest-even) --
template<>
struct GpuFmtTag<GPU_STORAGE_BF16> {
    typedef uint16_t ElemT;
    __device__ static inline float load(const void* base, int idx) {
        uint32_t bits = (uint32_t)((const uint16_t*)base)[idx] << 16;
        float v;
        memcpy(&v, &bits, sizeof(float));
        return v;
    }
    __device__ static inline void store(void* base, int idx, float v) {
        uint32_t bits;
        memcpy(&bits, &v, sizeof(uint32_t));
        // Preserve NaN (do not let rounding turn it into +/-inf).
        uint32_t exp = (bits >> 23) & 0xFFu;
        uint32_t mant = bits & 0x7FFFFFu;
        uint16_t out;
        if (exp == 0xFFu && mant != 0) {
            out = (uint16_t)((bits >> 16) | 0x0040u);
        } else {
            // Round-to-nearest-even on the discarded 16 bits.
            uint32_t lsb = (bits >> 16) & 1u;
            bits += 0x7FFFu + lsb;
            out = (uint16_t)(bits >> 16);
        }
        ((uint16_t*)base)[idx] = out;
    }
};

// --- FP8 E5M2 (1 sign, 5 exp bias 15, 2 mantissa) ---------------------------
template<>
struct GpuFmtTag<GPU_STORAGE_FP8_E5M2> {
    typedef uint8_t ElemT;
    __device__ static inline float load(const void* base, int idx) {
        const uint8_t fp8 = ((const uint8_t*)base)[idx];
        const uint32_t sign = (fp8 >> 7) & 1u;
        const uint32_t e5 = (fp8 >> 2) & 0x1Fu;
        const uint32_t m2 = fp8 & 0x3u;
        float value;
        if (e5 == 0x1Fu) {
            if (m2 != 0) {
                uint32_t bits = (sign << 31) | 0x7F800000u | (m2 << 21);
                memcpy(&value, &bits, sizeof(float));
                return value;
            }
            uint32_t bits = (sign << 31) | 0x7F800000u;  // +/- inf
            memcpy(&value, &bits, sizeof(float));
            return value;
        }
        if (e5 == 0) {
            value = ((float)m2 / 4.0f) * 0.00006103515625f;  // (m2/4) * 2^-14
            return sign ? -value : value;
        }
        const int exponent = (int)e5 - 15;
        const uint32_t exp_bits = (uint32_t)(exponent + 127) << 23;
        float scale;
        memcpy(&scale, &exp_bits, sizeof(float));
        value = (1.0f + (float)m2 / 4.0f) * scale;
        return sign ? -value : value;
    }
    __device__ static inline void store(void* base, int idx, float value) {
        uint32_t bits;
        memcpy(&bits, &value, sizeof(uint32_t));
        const uint32_t sign = (bits >> 31) & 1u;
        const uint32_t exp = (bits >> 23) & 0xFFu;
        const uint32_t mant = bits & 0x7FFFFFu;

        uint8_t out;
        if (exp == 0xFFu && mant != 0) {
            out = (uint8_t)((sign << 7) | 0x7Fu);  // canonical NaN
        } else if (exp == 0xFFu) {
            out = (uint8_t)((sign << 7) | 0x7Cu);  // infinity
        } else {
            const int32_t unbiased = (int32_t)exp - 127;
            if (unbiased > 15 || (unbiased == 15 && mant > 0x600000u)) {
                // Overflow: clamp to the finite max (57344 = 1.75 * 2^15).
                out = (uint8_t)((sign << 7) | 0x7Bu);
            } else if (unbiased >= -14) {
                const uint32_t e5 = (uint32_t)(unbiased + 15);
                uint32_t m2 = (mant >> 21) & 0x3u;
                const uint32_t rem = mant & 0x1FFFFFu;
                const uint32_t halfway = 0x100000u;
                if (rem > halfway || (rem == halfway && (m2 & 1u))) {
                    m2 += 1u;
                    if (m2 > 0x3u) {  // mantissa carry into the exponent
                        m2 = 0u;
                        uint32_t e_inc = e5 + 1u;
                        if (e_inc >= 31u) {  // rounded into inf -> clamp to finite max
                            out = (uint8_t)((sign << 7) | 0x7Bu);
                            ((uint8_t*)base)[idx] = out;
                            return;
                        }
                        out = (uint8_t)((sign << 7) | (e_inc << 2) | m2);
                        ((uint8_t*)base)[idx] = out;
                        return;
                    }
                }
                out = (uint8_t)((sign << 7) | (e5 << 2) | m2);
            } else if (unbiased < -16) {
                out = (uint8_t)(sign << 7);  // underflow -> +/-0
            } else {
                // Subnormal region: value = m * 2^-14 with 3 fractional bits.
                const uint32_t full = mant | 0x800000u;  // 24-bit value in [1,2)
                const int shift = (-14 - unbiased) + 21;
                uint32_t sub = 0;
                if (shift <= 0) {
                    sub = full << (-shift);
                } else {
                    sub = full >> shift;
                    const uint32_t rem = (shift >= 32) ? 0u : (full & ((1u << shift) - 1u));
                    const uint32_t halfway = (shift >= 32 || shift <= 0) ? 0u : (1u << (shift - 1));
                    if (shift < 32 && (rem > halfway || (rem == halfway && (sub & 1u)))) {
                        sub += 1u;
                    }
                }
                if (sub >= 4u) {
                    out = (uint8_t)((sign << 7) | (1u << 2));  // promote to smallest normal 2^-14
                } else {
                    out = (uint8_t)((sign << 7) | (sub & 0x3u));
                }
            }
        }
        ((uint8_t*)base)[idx] = out;
    }
};


// ----------------------------------------------------------------------------

// STRATEGY COMPUTATION HELPER (templated on the regrets format tag)

// ----------------------------------------------------------------------------

template<GpuStorageFormat RegFmt>
__device__ inline float compute_strategy_prob(
        const void* regrets, int offset, int active_range, int t, int action_count, int a
        ) {
    float r_sum = 0.0f;
    for (int i = 0; i < action_count; ++i) {
        float r = GpuFmtTag<RegFmt>::load(regrets, offset + i * active_range + t);
        if (r > 0.0f) r_sum += r;
    }
    if (r_sum > 0.0f) {
        float r = GpuFmtTag<RegFmt>::load(regrets, offset + a * active_range + t);
        return (r > 0.0f) ? (r / r_sum) : 0.0f;
    }
    return 1.0f / (float)action_count;
}

// ----------------------------------------------------------------------------

// FORWARD PASS  (RegFmt, CumFmt, ReachFmt)

// ----------------------------------------------------------------------------

template<GpuStorageFormat RegFmt, GpuStorageFormat CumFmt, GpuStorageFormat ReachFmt>
__global__ void forward_pass_kernel(
        const GpuState* states, int num_states, int level_start, int level_count, int next_level_start,
        void* regrets, const void* cum_strategies, const void* reach_probs_in, void* reach_probs_out,
        int range1_size, int range2_size,
        const GpuRangeCard* range_cards_0, const GpuRangeCard* range_cards_1,
        const uint8_t* locked
        ) {
    int max_range_size = (range1_size > range2_size) ? range1_size : range2_size;
    int node_in_level = blockIdx.x;
    if (node_in_level >= level_count) return;

    int t = blockIdx.y * blockDim.x + threadIdx.x;
    if (t >= max_range_size) return;

    int node_data_size = range1_size + range2_size;
    int state_idx = level_start + node_in_level;

    const GpuState& state = states[state_idx];

    if (unpack_node_type(state.packed) == 0) { // ACTION node

        int action_count = unpack_action_count(state.packed);
        int offset = state.trainable_offset;
        int active_range = (unpack_player(state.packed) == 0) ? range1_size : range2_size;

        // 2. Propagate reach for BOTH players
        for (int a = 0; a < action_count; ++a) {
            int child_idx = state.child_start_idx + a;
            if (child_idx < num_states) {
                const GpuState& child_state = states[child_idx];
                int p0_parent = node_in_level * node_data_size + t;
                int p0_child  = (child_idx - next_level_start) * node_data_size + t;
                int p1_parent = node_in_level * node_data_size + range1_size + t;
                int p1_child  = (child_idx - next_level_start) * node_data_size + range1_size + t;

                if (t < range1_size) {
                    int card1 = range_cards_0[t].card1;
                    int card2 = range_cards_0[t].card2;
                    if (card1 == unpack_turn_card(child_state.packed) || card2 == unpack_turn_card(child_state.packed) ||
                            card1 == unpack_river_card(child_state.packed) || card2 == unpack_river_card(child_state.packed)) {
                        GpuFmtTag<ReachFmt>::store(reach_probs_out, p0_child, 0.0f);
                    } else {
                        if (unpack_player(state.packed) == 0) {
                            float strat;
                            if (is_locked(locked, offset + t)) {
                                strat = GpuFmtTag<CumFmt>::load(cum_strategies, offset + a * range1_size + t);
                            } else {
                                strat = compute_strategy_prob<RegFmt>(regrets, offset, range1_size, t, action_count, a);
                            }
                            GpuFmtTag<ReachFmt>::store(reach_probs_out, p0_child, GpuFmtTag<ReachFmt>::load(reach_probs_in, p0_parent) * strat);
                        } else {
                            GpuFmtTag<ReachFmt>::store(reach_probs_out, p0_child, GpuFmtTag<ReachFmt>::load(reach_probs_in, p0_parent)); // Passive copy
                        }
                    }
                }

                if (t < range2_size) {
                    int card1 = range_cards_1[t].card1;
                    int card2 = range_cards_1[t].card2;
                    if (card1 == unpack_turn_card(child_state.packed) || card2 == unpack_turn_card(child_state.packed) ||
                            card1 == unpack_river_card(child_state.packed) || card2 == unpack_river_card(child_state.packed)) {
                        GpuFmtTag<ReachFmt>::store(reach_probs_out, p1_child, 0.0f);
                    } else {
                        if (unpack_player(state.packed) == 1) {
                            float strat;
                            if (is_locked(locked, offset + t)) {
                                strat = GpuFmtTag<CumFmt>::load(cum_strategies, offset + a * range2_size + t);
                            } else {
                                strat = compute_strategy_prob<RegFmt>(regrets, offset, range2_size, t, action_count, a);
                            }
                            GpuFmtTag<ReachFmt>::store(reach_probs_out, p1_child, GpuFmtTag<ReachFmt>::load(reach_probs_in, p1_parent) * strat);
                        } else {
                            GpuFmtTag<ReachFmt>::store(reach_probs_out, p1_child, GpuFmtTag<ReachFmt>::load(reach_probs_in, p1_parent)); // Passive copy
                        }
                    }
                }
            }
        }
    } else if (unpack_node_type(state.packed) == 3) { // CHANCE node
        float scale = 1.0f / (float)(unpack_action_count(state.packed) - 2);
        for (int c = 0; c < unpack_action_count(state.packed); ++c) {
            int child_idx = state.child_start_idx + c;
            if (child_idx < num_states) {
                const GpuState& child_state = states[child_idx];
                int p0_parent = node_in_level * node_data_size + t;
                int p0_child  = (child_idx - next_level_start) * node_data_size + t;
                int p1_parent = node_in_level * node_data_size + range1_size + t;
                int p1_child  = (child_idx - next_level_start) * node_data_size + range1_size + t;

                if (t < range1_size) {
                    int card1 = range_cards_0[t].card1;
                    int card2 = range_cards_0[t].card2;
                    if (card1 == unpack_turn_card(child_state.packed) || card2 == unpack_turn_card(child_state.packed) ||
                            card1 == unpack_river_card(child_state.packed) || card2 == unpack_river_card(child_state.packed)) {
                        GpuFmtTag<ReachFmt>::store(reach_probs_out, p0_child, 0.0f);
                    } else {
                        GpuFmtTag<ReachFmt>::store(reach_probs_out, p0_child, GpuFmtTag<ReachFmt>::load(reach_probs_in, p0_parent) * scale);
                    }
                }

                if (t < range2_size) {
                    int card1 = range_cards_1[t].card1;
                    int card2 = range_cards_1[t].card2;
                    if (card1 == unpack_turn_card(child_state.packed) || card2 == unpack_turn_card(child_state.packed) ||
                            card1 == unpack_river_card(child_state.packed) || card2 == unpack_river_card(child_state.packed)) {
                        GpuFmtTag<ReachFmt>::store(reach_probs_out, p1_child, 0.0f);
                    } else {
                        GpuFmtTag<ReachFmt>::store(reach_probs_out, p1_child, GpuFmtTag<ReachFmt>::load(reach_probs_in, p1_parent) * scale);
                    }
                }
            }
        }
    }
}



// ----------------------------------------------------------------------------

// SHOWDOWN PASS  (ReachFmt, LeafFmt)

// ----------------------------------------------------------------------------

// One thread per showdown side. Combos for both players are already sorted
// descending by rank (weakest first). Using 52-card inclusion-exclusion prefix
// sums, each side's utility is computed in a single O(my_size + op_size) sweep
// instead of the previous O(my_size * op_size) nested loop.
//
// Standard Hold'em payoffs are win = +1, lose = -1, so the tie term
// tie * 0.5 * (win_payoff + lose_payoff) == 0 and can be dropped. Any identical
// hole-card combo has my_comb.rank == op_comb.rank, so it is never in the
// strictly-weaker set nor the strictly-stronger set: single-card subtraction is
// exact with no double-subtraction, matching PCfrSolver::showdownUtility.
#define SD_BLOCK_SIZE 32

template<GpuStorageFormat ReachFmt, GpuStorageFormat LeafFmt>
__global__ void showdown_pass_kernel(
        const GpuState* states, int n_sd,
        const ShowdownPrecalc* showdowns, const GpuShowdownComb* combs,
        const void* reach_probs, void* leaf_utilities,
        int range1_size, int range2_size, float win_payoff, float lose_payoff,
        int level_start
        ) {
    int task = blockIdx.x * blockDim.x + threadIdx.x;
    int sd_idx = task >> 1;
    int side = task & 1;  // 0 = OOP (player 0), 1 = IP (player 1)
    if (sd_idx >= n_sd) return;

    const ShowdownPrecalc& sd = showdowns[sd_idx];
    int state_idx = sd.state_idx;

    int node_data_size = range1_size + range2_size;
    int reach_p0_offset = (state_idx - level_start) * node_data_size;
    int reach_p1_offset = (state_idx - level_start) * node_data_size + range1_size;

    int util_p0_offset = states[state_idx].child_start_idx * node_data_size;
    int util_p1_offset = states[state_idx].child_start_idx * node_data_size + range1_size;

    // Acting player / opponent comb slices and reach offsets depend on the side.
    const int my_start  = (side == 0) ? sd.player_comb_start : sd.oppo_comb_start;
    const int my_size   = (side == 0) ? sd.player_size : sd.oppo_size;
    const int op_start  = (side == 0) ? sd.oppo_comb_start : sd.player_comb_start;
    const int op_size   = (side == 0) ? sd.oppo_size : sd.player_size;
    const int op_reach_off = (side == 0) ? reach_p1_offset : reach_p0_offset;
    const int my_util_off  = (side == 0) ? util_p0_offset : util_p1_offset;

    // Per-thread shared-memory card sums. 32 threads * 3 * 52 * 4 B ~= 20 KB.
    __shared__ float total_cs[SD_BLOCK_SIZE][52];
    __shared__ float win_cs[SD_BLOCK_SIZE][52];
    __shared__ float wt_cs[SD_BLOCK_SIZE][52];
    const int lane = threadIdx.x;
    for (int c = 0; c < 52; ++c) {
        total_cs[lane][c] = 0.0f;
        win_cs[lane][c] = 0.0f;
        wt_cs[lane][c] = 0.0f;
    }

    // Pre-scan the opponent once: total reach and per-card totals.
    float total_sum = 0.0f;
    for (int j = 0; j < op_size; ++j) {
        const GpuShowdownComb& op_comb = combs[op_start + j];
        float r = GpuFmtTag<ReachFmt>::load(reach_probs, op_reach_off + op_comb.reach_prob_index);
        total_sum += r;
        int c1 = op_comb.card1;
        int c2 = op_comb.card2;
        if (c1 >= 0 && c1 < 52) total_cs[lane][c1] += r;
        if (c2 >= 0 && c2 < 52) total_cs[lane][c2] += r;
    }

    // Single rank-sorted sweep over the acting player's combos (weakest -> strongest).
    float win_sum = 0.0f;
    float wt_sum = 0.0f;
    int j_win = 0;
    int j_tie = 0;
    for (int i = 0; i < my_size; ++i) {
        const GpuShowdownComb& my_comb = combs[my_start + i];

        // Strictly weaker opponents (my rank < op rank => win).
        while (j_win < op_size && my_comb.rank < combs[op_start + j_win].rank) {
            const GpuShowdownComb& op_comb = combs[op_start + j_win];
            float r = GpuFmtTag<ReachFmt>::load(reach_probs, op_reach_off + op_comb.reach_prob_index);
            win_sum += r;
            int c1 = op_comb.card1;
            int c2 = op_comb.card2;
            if (c1 >= 0 && c1 < 52) win_cs[lane][c1] += r;
            if (c2 >= 0 && c2 < 52) win_cs[lane][c2] += r;
            ++j_win;
        }

        // Weaker-or-tied opponents (my rank <= op rank).
        while (j_tie < op_size && my_comb.rank <= combs[op_start + j_tie].rank) {
            const GpuShowdownComb& op_comb = combs[op_start + j_tie];
            float r = GpuFmtTag<ReachFmt>::load(reach_probs, op_reach_off + op_comb.reach_prob_index);
            wt_sum += r;
            int c1 = op_comb.card1;
            int c2 = op_comb.card2;
            if (c1 >= 0 && c1 < 52) wt_cs[lane][c1] += r;
            if (c2 >= 0 && c2 < 52) wt_cs[lane][c2] += r;
            ++j_tie;
        }

        int mc1 = my_comb.card1;
        int mc2 = my_comb.card2;
        float wc1 = (mc1 >= 0 && mc1 < 52) ? win_cs[lane][mc1] : 0.0f;
        float wc2 = (mc2 >= 0 && mc2 < 52) ? win_cs[lane][mc2] : 0.0f;
        float tc1 = (mc1 >= 0 && mc1 < 52) ? total_cs[lane][mc1] : 0.0f;
        float tc2 = (mc2 >= 0 && mc2 < 52) ? total_cs[lane][mc2] : 0.0f;
        float wtc1 = (mc1 >= 0 && mc1 < 52) ? wt_cs[lane][mc1] : 0.0f;
        float wtc2 = (mc2 >= 0 && mc2 < 52) ? wt_cs[lane][mc2] : 0.0f;

        float win_u = win_sum - wc1 - wc2;
        float lose_u = (total_sum - wt_sum) - (tc1 - wtc1) - (tc2 - wtc2);

        float ev = ((win_u * win_payoff) + (lose_u * lose_payoff)) * (states[state_idx].pot * 0.5f);
        GpuFmtTag<LeafFmt>::store(leaf_utilities, my_util_off + my_comb.reach_prob_index, ev);
    }
}



// ----------------------------------------------------------------------------

// TERMINAL PASS  (ReachFmt, LeafFmt)

// ----------------------------------------------------------------------------

template<GpuStorageFormat ReachFmt, GpuStorageFormat LeafFmt>
__global__ void eval_terminal_nodes_kernel(
        const GpuState* states, int num_states, int level_start,
        const void* reach_probs, void* leaf_utilities,
        int range1_size, int range2_size,
        const GpuRangeCard* range_cards_0, const GpuRangeCard* range_cards_1,
        const int* p0_to_p1_map, const int* p1_to_p0_map
        ) {
    int node_in_level = blockIdx.x;
    int state_idx = level_start + node_in_level;

    if (state_idx >= num_states) return;

    const GpuState& state = states[state_idx];

    if (unpack_node_type(state.packed) != 2) return;

    int node_data_size = range1_size + range2_size;
    int reach_p0_offset = node_in_level * node_data_size;
    int reach_p1_offset = node_in_level * node_data_size + range1_size;

    int util_p0_offset = states[state_idx].child_start_idx * node_data_size;
    int util_p1_offset = states[state_idx].child_start_idx * node_data_size + range1_size;

    float fold_payoff = state.pot;

    // --- OOP (Player 0) Evaluation ---
    {
        float oppo_sum = 0.0f;
        float card_sum[52];
        for (int c = 0; c < 52; ++c) card_sum[c] = 0.0f;

        for (int i = 0; i < range2_size; ++i) {
            float r = GpuFmtTag<ReachFmt>::load(reach_probs, reach_p1_offset + i);
            oppo_sum += r;
            card_sum[range_cards_1[i].card1] += r;
            card_sum[range_cards_1[i].card2] += r;
        }

        for (int t = threadIdx.x; t < range1_size; t += blockDim.x) {
            int my_card1 = range_cards_0[t].card1;
            int my_card2 = range_cards_0[t].card2;
            float effective_oppo = oppo_sum - card_sum[my_card1] - card_sum[my_card2];

            int same_hand_idx = p0_to_p1_map[t];
            if (same_hand_idx >= 0) {
                effective_oppo += GpuFmtTag<ReachFmt>::load(reach_probs, reach_p1_offset + same_hand_idx);
            }

            GpuFmtTag<LeafFmt>::store(leaf_utilities, util_p0_offset + t, (unpack_player(state.packed) == 0) ? (-fold_payoff * effective_oppo) : (fold_payoff * effective_oppo));
        }
    }

    // --- IP (Player 1) Evaluation ---
    {
        float oppo_sum = 0.0f;
        float card_sum[52];
        for (int c = 0; c < 52; ++c) card_sum[c] = 0.0f;

        for (int i = 0; i < range1_size; ++i) {
            float r = GpuFmtTag<ReachFmt>::load(reach_probs, reach_p0_offset + i);
            oppo_sum += r;
            card_sum[range_cards_0[i].card1] += r;
            card_sum[range_cards_0[i].card2] += r;
        }

        for (int t = threadIdx.x; t < range2_size; t += blockDim.x) {
            int my_card1 = range_cards_1[t].card1;
            int my_card2 = range_cards_1[t].card2;
            float effective_oppo = oppo_sum - card_sum[my_card1] - card_sum[my_card2];

            int same_hand_idx = p1_to_p0_map[t];
            if (same_hand_idx >= 0) {
                effective_oppo += GpuFmtTag<ReachFmt>::load(reach_probs, reach_p0_offset + same_hand_idx);
            }

            GpuFmtTag<LeafFmt>::store(leaf_utilities, util_p1_offset + t, (unpack_player(state.packed) == 1) ? (-fold_payoff * effective_oppo) : (fold_payoff * effective_oppo));
        }
    }


}



// ----------------------------------------------------------------------------

// BACKWARD PASS  (RegFmt, CumFmt, ReachFmt, UtilFmt, LeafFmt)

// ----------------------------------------------------------------------------

template<GpuStorageFormat RegFmt, GpuStorageFormat CumFmt, GpuStorageFormat ReachFmt,
         GpuStorageFormat UtilFmt, GpuStorageFormat LeafFmt>
__global__ void backward_pass_kernel(
        const GpuState* states, int num_states, int level_start, int level_count,
        void* regrets, void* cum_strategies,
        const void* reach_probs, const void* leaf_utilities, const void* utilities_in, void* utilities_out, int next_level_start,
        int range1_size, int range2_size, const GpuRangeCard* range_cards_0, const GpuRangeCard* range_cards_1, const float* dcfr_coeffs,
        const uint8_t* locked
        ) {
    (void)reach_probs;  // backward pass does not consume reach directly
    int max_range_size = (range1_size > range2_size) ? range1_size : range2_size;
    int node_in_level = blockIdx.x;
    if (node_in_level >= level_count) return;

    int t = blockIdx.y * blockDim.x + threadIdx.x;
    if (t >= max_range_size) return;

    int node_data_size = range1_size + range2_size;
    int state_idx = level_start + node_in_level;

    float alpha_coef = dcfr_coeffs[0];
    float strategy_coef = dcfr_coeffs[1];

    const GpuState& state = states[state_idx];

    int p0_offset = node_in_level * node_data_size;
    int p1_offset = node_in_level * node_data_size + range1_size;



    if (unpack_node_type(state.packed) == 0) { // ACTION node

        int action_count = unpack_action_count(state.packed);
        int offset = state.trainable_offset;

        // P0 Processing
        if (t < range1_size) {
            float state_utility = 0.0f;

            for (int a = 0; a < action_count; ++a) {
                float strat = 0.0f;
                if (unpack_player(state.packed) == 0) {
                    if (is_locked(locked, offset + t)) {
                        strat = GpuFmtTag<CumFmt>::load(cum_strategies, offset + a * range1_size + t);
                    } else {
                        strat = compute_strategy_prob<RegFmt>(regrets, offset, range1_size, t, action_count, a);
                    }
                }

                // Passive player assumes strategy 1.0 down the path they were forced into
                if (unpack_player(state.packed) != 0) strat = 1.0f;

                int child_idx = state.child_start_idx + a;

                float child_util = 0.0f;
                int child_type = unpack_node_type(states[child_idx].packed);
                if (child_type == 1 || child_type == 2) {
                    child_util = GpuFmtTag<LeafFmt>::load(leaf_utilities, states[child_idx].child_start_idx * node_data_size + t);
                } else {
                    child_util = GpuFmtTag<UtilFmt>::load(utilities_in, (child_idx - next_level_start) * node_data_size + t);
                }
                state_utility += strat * child_util;
            }

            GpuFmtTag<UtilFmt>::store(utilities_out, p0_offset + t, state_utility);

            if (unpack_player(state.packed) == 0) { // Update Regrets for P0
                if (!is_locked(locked, offset + t)) {
                    for (int a = 0; a < action_count; ++a) {
                        int child_idx = state.child_start_idx + a;

                        float child_util = 0.0f;
                        int child_type = unpack_node_type(states[child_idx].packed);
                        if (child_type == 1 || child_type == 2) {
                            child_util = GpuFmtTag<LeafFmt>::load(leaf_utilities, states[child_idx].child_start_idx * node_data_size + t);
                        } else {
                            child_util = GpuFmtTag<UtilFmt>::load(utilities_in, (child_idx - next_level_start) * node_data_size + t);
                        }

                        int idx = offset + a * range1_size + t;

                        float r_plus_val = GpuFmtTag<RegFmt>::load(regrets, idx);
                        r_plus_val += (child_util - state_utility);

                        // DCFR: damp regrets
                        if (r_plus_val > 0.0f) {
                            r_plus_val *= alpha_coef;
                        } else {
                            r_plus_val *= 0.5f; // beta = 0.5
                        }

                        GpuFmtTag<RegFmt>::store(regrets, idx, r_plus_val);

                        // DCFR: damp and accumulate average strategy
                        float cum_strat = GpuFmtTag<CumFmt>::load(cum_strategies, idx);

                        float strat;
                        if (is_locked(locked, offset + t)) {
                            strat = GpuFmtTag<CumFmt>::load(cum_strategies, idx);
                        } else {
                            strat = compute_strategy_prob<RegFmt>(regrets, offset, range1_size, t, action_count, a);
                        }

                        cum_strat = cum_strat * 0.9f + strat * strategy_coef; // theta = 0.9

                        GpuFmtTag<CumFmt>::store(cum_strategies, idx, cum_strat);
                    }
                }
            }
        }

        // P1 Processing
        if (t < range2_size) {
            float state_utility = 0.0f;

            for (int a = 0; a < action_count; ++a) {
                float strat = 0.0f;
                if (unpack_player(state.packed) == 1) {
                    if (is_locked(locked, offset + t)) {
                        strat = GpuFmtTag<CumFmt>::load(cum_strategies, offset + a * range2_size + t);
                    } else {
                        strat = compute_strategy_prob<RegFmt>(regrets, offset, range2_size, t, action_count, a);
                    }
                }

                if (unpack_player(state.packed) != 1) strat = 1.0f;

                int child_idx = state.child_start_idx + a;

                float child_util = 0.0f;
                int child_type = unpack_node_type(states[child_idx].packed);
                if (child_type == 1 || child_type == 2) {
                    child_util = GpuFmtTag<LeafFmt>::load(leaf_utilities, states[child_idx].child_start_idx * node_data_size + range1_size + t);
                } else {
                    child_util = GpuFmtTag<UtilFmt>::load(utilities_in, (child_idx - next_level_start) * node_data_size + range1_size + t);
                }
                state_utility += strat * child_util;
            }

            GpuFmtTag<UtilFmt>::store(utilities_out, p1_offset + t, state_utility);

            if (unpack_player(state.packed) == 1) { // Update Regrets for P1
                if (!is_locked(locked, offset + t)) {
                    for (int a = 0; a < action_count; ++a) {
                        int child_idx = state.child_start_idx + a;

                        float child_util = 0.0f;
                        int child_type = unpack_node_type(states[child_idx].packed);
                        if (child_type == 1 || child_type == 2) {
                            child_util = GpuFmtTag<LeafFmt>::load(leaf_utilities, states[child_idx].child_start_idx * node_data_size + range1_size + t);
                        } else {
                            child_util = GpuFmtTag<UtilFmt>::load(utilities_in, (child_idx - next_level_start) * node_data_size + range1_size + t);
                        }

                        int idx = offset + a * range2_size + t;

                        float r_plus_val = GpuFmtTag<RegFmt>::load(regrets, idx);
                        r_plus_val += (child_util - state_utility);

                        // DCFR: damp regrets
                        if (r_plus_val > 0.0f) {
                            r_plus_val *= alpha_coef;
                        } else {
                            r_plus_val *= 0.5f; // beta = 0.5
                        }

                        GpuFmtTag<RegFmt>::store(regrets, idx, r_plus_val);

                        // DCFR: damp and accumulate average strategy
                        float cum_strat = GpuFmtTag<CumFmt>::load(cum_strategies, idx);

                        float strat;
                        if (is_locked(locked, offset + t)) {
                            strat = GpuFmtTag<CumFmt>::load(cum_strategies, idx);
                        } else {
                            strat = compute_strategy_prob<RegFmt>(regrets, offset, range2_size, t, action_count, a);
                        }

                        cum_strat = cum_strat * 0.9f + strat * strategy_coef; // theta = 0.9

                        GpuFmtTag<CumFmt>::store(cum_strategies, idx, cum_strat);
                    }
                }
            }
        }

    } else if (unpack_node_type(state.packed) == 3) { // CHANCE node

        int child_idx = state.child_start_idx;
        float p0_util = 0.0f;
        float p1_util = 0.0f;

        for (int j = 0; j < unpack_action_count(state.packed); ++j) {
            const GpuState& child_state = states[child_idx + j];

            if (t < range1_size) {
                int c1 = range_cards_0[t].card1;
                int c2 = range_cards_0[t].card2;
                if (c1 != unpack_turn_card(child_state.packed) && c2 != unpack_turn_card(child_state.packed) &&
                        c1 != unpack_river_card(child_state.packed) && c2 != unpack_river_card(child_state.packed)) {
                    int child_type = unpack_node_type(child_state.packed);
                    if (child_type == 1 || child_type == 2) {
                        p0_util += GpuFmtTag<LeafFmt>::load(leaf_utilities, child_state.child_start_idx * node_data_size + t);
                    } else {
                        p0_util += GpuFmtTag<UtilFmt>::load(utilities_in, (child_idx + j - next_level_start) * node_data_size + t);
                    }
                }
            }

            if (t < range2_size) {
                int c1 = range_cards_1[t].card1;
                int c2 = range_cards_1[t].card2;
                if (c1 != unpack_turn_card(child_state.packed) && c2 != unpack_turn_card(child_state.packed) &&
                        c1 != unpack_river_card(child_state.packed) && c2 != unpack_river_card(child_state.packed)) {
                    int child_type = unpack_node_type(child_state.packed);
                    if (child_type == 1 || child_type == 2) {
                        p1_util += GpuFmtTag<LeafFmt>::load(leaf_utilities, child_state.child_start_idx * node_data_size + range1_size + t);
                    } else {
                        p1_util += GpuFmtTag<UtilFmt>::load(utilities_in, (child_idx + j - next_level_start) * node_data_size + range1_size + t);
                    }
                }
            }
        }

        if (t < range1_size) {
            GpuFmtTag<UtilFmt>::store(utilities_out, p0_offset + t, p0_util);
        }

        if (t < range2_size) {
            GpuFmtTag<UtilFmt>::store(utilities_out, p1_offset + t, p1_util);
        }
    }
}


// ----------------------------------------------------------------------------
// TURN-CHUNK BOUNDARY KERNELS (Part 2a)
//
// These kernels isolate the turn-card dimension so the solver can process one
// turn-card chunk at a time. They intentionally mirror the CHANCE reach/util
// arithmetic in forward_pass_kernel / backward_pass_kernel above, but expose
// explicit boundary buffers (d_turn_chance_reach and d_turn_chance_util).
// ----------------------------------------------------------------------------

template<GpuStorageFormat RegFmt, GpuStorageFormat CumFmt, GpuStorageFormat ReachFmt>
__global__ void seed_turn_chunk_reach_kernel(
        const GpuState* states, int num_states, int level_start, int level_count,
        int next_level_start, void* regrets, const void* cum_strategies,
        const void* reach_probs_in, void* reach_probs_out, void* turn_chance_reach,
        int range1_size, int range2_size, int turn_card,
        const GpuRangeCard* range_cards_0, const GpuRangeCard* range_cards_1,
        const uint8_t* locked) {
    int max_range_size = (range1_size > range2_size) ? range1_size : range2_size;
    int node_in_level = blockIdx.x;
    if (node_in_level >= level_count) return;
    int t = blockIdx.y * blockDim.x + threadIdx.x;
    if (t >= max_range_size) return;

    int node_data_size = range1_size + range2_size;
    int state_idx = level_start + node_in_level;
    const GpuState& state = states[state_idx];

    if (unpack_node_type(state.packed) == 0) { // ACTION node
        int action_count = unpack_action_count(state.packed);
        int offset = state.trainable_offset;
        for (int a = 0; a < action_count; ++a) {
            int child_idx = state.child_start_idx + a;
            if (child_idx < num_states) {
                const GpuState& child_state = states[child_idx];
                int p0_parent = node_in_level * node_data_size + t;
                int p0_child  = (child_idx - next_level_start) * node_data_size + t;
                int p1_parent = node_in_level * node_data_size + range1_size + t;
                int p1_child  = (child_idx - next_level_start) * node_data_size + range1_size + t;
                if (t < range1_size) {
                    int card1 = range_cards_0[t].card1;
                    int card2 = range_cards_0[t].card2;
                    if (card1 == unpack_turn_card(child_state.packed) || card2 == unpack_turn_card(child_state.packed) ||
                        card1 == unpack_river_card(child_state.packed) || card2 == unpack_river_card(child_state.packed)) {
                        GpuFmtTag<ReachFmt>::store(reach_probs_out, p0_child, 0.0f);
                    } else {
                        if (unpack_player(state.packed) == 0) {
                            float strat = is_locked(locked, offset + t)
                                ? GpuFmtTag<CumFmt>::load(cum_strategies, offset + a * range1_size + t)
                                : compute_strategy_prob<RegFmt>(regrets, offset, range1_size, t, action_count, a);
                            GpuFmtTag<ReachFmt>::store(reach_probs_out, p0_child, GpuFmtTag<ReachFmt>::load(reach_probs_in, p0_parent) * strat);
                        } else {
                            GpuFmtTag<ReachFmt>::store(reach_probs_out, p0_child, GpuFmtTag<ReachFmt>::load(reach_probs_in, p0_parent));
                        }
                    }
                }
                if (t < range2_size) {
                    int card1 = range_cards_1[t].card1;
                    int card2 = range_cards_1[t].card2;
                    if (card1 == unpack_turn_card(child_state.packed) || card2 == unpack_turn_card(child_state.packed) ||
                        card1 == unpack_river_card(child_state.packed) || card2 == unpack_river_card(child_state.packed)) {
                        GpuFmtTag<ReachFmt>::store(reach_probs_out, p1_child, 0.0f);
                    } else {
                        if (unpack_player(state.packed) == 1) {
                            float strat = is_locked(locked, offset + t)
                                ? GpuFmtTag<CumFmt>::load(cum_strategies, offset + a * range2_size + t)
                                : compute_strategy_prob<RegFmt>(regrets, offset, range2_size, t, action_count, a);
                            GpuFmtTag<ReachFmt>::store(reach_probs_out, p1_child, GpuFmtTag<ReachFmt>::load(reach_probs_in, p1_parent) * strat);
                        } else {
                            GpuFmtTag<ReachFmt>::store(reach_probs_out, p1_child, GpuFmtTag<ReachFmt>::load(reach_probs_in, p1_parent));
                        }
                    }
                }
            }
        }
    } else if (unpack_node_type(state.packed) == 3) { // CHANCE node
        int action_count = unpack_action_count(state.packed);
        float scale = 1.0f / (float)(action_count - 2);
        for (int c = 0; c < action_count; ++c) {
            int child_idx = state.child_start_idx + c;
            if (child_idx < num_states) {
                const GpuState& child_state = states[child_idx];
                int child_turn = unpack_turn_card(child_state.packed);
                int p0_parent = node_in_level * node_data_size + t;
                int p0_child  = (child_idx - next_level_start) * node_data_size + t;
                int p1_parent = node_in_level * node_data_size + range1_size + t;
                int p1_child  = (child_idx - next_level_start) * node_data_size + range1_size + t;
                if (t < range1_size) {
                    int card1 = range_cards_0[t].card1;
                    int card2 = range_cards_0[t].card2;
                    if (card1 == child_turn || card2 == child_turn ||
                        card1 == unpack_river_card(child_state.packed) || card2 == unpack_river_card(child_state.packed)) {
                        GpuFmtTag<ReachFmt>::store(reach_probs_out, p0_child, 0.0f);
                    } else {
                        GpuFmtTag<ReachFmt>::store(reach_probs_out, p0_child, GpuFmtTag<ReachFmt>::load(reach_probs_in, p0_parent) * scale);
                    }
                }
                if (t < range2_size) {
                    int card1 = range_cards_1[t].card1;
                    int card2 = range_cards_1[t].card2;
                    if (card1 == child_turn || card2 == child_turn ||
                        card1 == unpack_river_card(child_state.packed) || card2 == unpack_river_card(child_state.packed)) {
                        GpuFmtTag<ReachFmt>::store(reach_probs_out, p1_child, 0.0f);
                    } else {
                        GpuFmtTag<ReachFmt>::store(reach_probs_out, p1_child, GpuFmtTag<ReachFmt>::load(reach_probs_in, p1_parent) * scale);
                    }
                }
                // Capture CHANCE reach for the selected turn card. The layout is
                // [node_in_level][node_data_size] so downstream chunked passes can
                // seed from a stable boundary buffer.
                if (child_turn == turn_card) {
                    int base = node_in_level * node_data_size;
                    if (t < range1_size) {
                        float v = GpuFmtTag<ReachFmt>::load(reach_probs_out, p0_child);
                        GpuFmtTag<ReachFmt>::store(turn_chance_reach, base + t, v);
                    }
                    if (t < range2_size) {
                        float v = GpuFmtTag<ReachFmt>::load(reach_probs_out, p1_child);
                        GpuFmtTag<ReachFmt>::store(turn_chance_reach, base + range1_size + t, v);
                    }
                }
            }
        }
    }
}

template<GpuStorageFormat UtilFmt, GpuStorageFormat LeafFmt>
__global__ void accum_turn_chunk_util_kernel(
        const GpuState* states, int num_states, int level_start, int level_count,
        const void* leaf_utilities, const void* utilities_in, void* turn_chance_util,
        int next_level_start, int range1_size, int range2_size,
        const GpuRangeCard* range_cards_0, const GpuRangeCard* range_cards_1,
        int turn_card) {
    int max_range_size = (range1_size > range2_size) ? range1_size : range2_size;
    int node_in_level = blockIdx.x;
    if (node_in_level >= level_count) return;
    int t = blockIdx.y * blockDim.x + threadIdx.x;
    if (t >= max_range_size) return;

    int node_data_size = range1_size + range2_size;
    int state_idx = level_start + node_in_level;
    const GpuState& state = states[state_idx];
    if (unpack_node_type(state.packed) != 3) return; // CHANCE only

    int action_count = unpack_action_count(state.packed);
    float p0_util = 0.0f;
    float p1_util = 0.0f;
    for (int j = 0; j < action_count; ++j) {
        int child_idx = state.child_start_idx + j;
        if (child_idx >= num_states) continue;
        const GpuState& child_state = states[child_idx];
        int child_turn = unpack_turn_card(child_state.packed);
        if (child_turn != turn_card) continue;
        int child_type = unpack_node_type(child_state.packed);
        if (t < range1_size) {
            int c1 = range_cards_0[t].card1;
            int c2 = range_cards_0[t].card2;
            if (c1 != child_turn && c2 != child_turn &&
                c1 != unpack_river_card(child_state.packed) && c2 != unpack_river_card(child_state.packed)) {
                p0_util += (child_type == 1 || child_type == 2)
                    ? GpuFmtTag<LeafFmt>::load(leaf_utilities, child_state.child_start_idx * node_data_size + t)
                    : GpuFmtTag<UtilFmt>::load(utilities_in, (child_idx - next_level_start) * node_data_size + t);
            }
        }
        if (t < range2_size) {
            int c1 = range_cards_1[t].card1;
            int c2 = range_cards_1[t].card2;
            if (c1 != child_turn && c2 != child_turn &&
                c1 != unpack_river_card(child_state.packed) && c2 != unpack_river_card(child_state.packed)) {
                p1_util += (child_type == 1 || child_type == 2)
                    ? GpuFmtTag<LeafFmt>::load(leaf_utilities, child_state.child_start_idx * node_data_size + range1_size + t)
                    : GpuFmtTag<UtilFmt>::load(utilities_in, (child_idx - next_level_start) * node_data_size + range1_size + t);
            }
        }
    }
    int base = node_in_level * node_data_size;
    if (t < range1_size) {
        float cur = GpuFmtTag<UtilFmt>::load(turn_chance_util, base + t);
        GpuFmtTag<UtilFmt>::store(turn_chance_util, base + t, cur + p0_util);
    }
    if (t < range2_size) {
        float cur = GpuFmtTag<UtilFmt>::load(turn_chance_util, base + range1_size + t);
        GpuFmtTag<UtilFmt>::store(turn_chance_util, base + range1_size + t, cur + p1_util);
    }
}


// ----------------------------------------------------------------------------
// HOST RUNTIME HELPERS (extern C ABI declared in HipSymbols.h)
// ----------------------------------------------------------------------------

extern "C" {

bool hip_initialize_device(int device) {
    hipError_t err = hipSetDevice(device);
    return err == hipSuccess;
}

int hip_get_device_count() {
    int count = 0;
    hipError_t err = hipGetDeviceCount(&count);
    if (err != hipSuccess) return -1;
    return count;
}

bool hip_get_device_info(int device_index, char* name, size_t name_len,
                         char* gcn_arch, size_t arch_len, size_t* vram_bytes) {
    hipDeviceProp_t prop;
    if (hipGetDeviceProperties(&prop, device_index) != hipSuccess) return false;
    if (name && name_len > 0) {
        snprintf(name, name_len, "%s", prop.name);
    }
    if (gcn_arch && arch_len > 0) {
        snprintf(gcn_arch, arch_len, "%s", prop.gcnArchName);
    }
    if (vram_bytes) {
        *vram_bytes = (size_t)prop.totalGlobalMem;
    }
    return true;
}

bool hip_get_device_mem_info(int device_index, size_t* free_bytes, size_t* total_bytes) {
    if (!free_bytes || !total_bytes) return false;
    if (device_index < 0) return false;
    int device_count = 0;
    if (hipGetDeviceCount(&device_count) != hipSuccess) return false;
    if (device_index >= device_count) return false;

    // Save the currently active device so callers do not observe a side effect.
    int previous_device = -1;
    bool have_previous = (hipGetDevice(&previous_device) == hipSuccess);

    if (hipSetDevice(device_index) != hipSuccess) return false;

    size_t free_mem = 0;
    size_t total_mem = 0;
    hipError_t err = hipMemGetInfo(&free_mem, &total_mem);

    // Best-effort restore of the previously active device.
    if (have_previous && previous_device >= 0) {
        (void)hipSetDevice(previous_device);
    }

    if (err != hipSuccess) return false;
    *free_bytes = free_mem;
    *total_bytes = total_mem;
    return true;
}

void* hip_allocate_device(size_t size, int device) {
    if (hipSetDevice(device) != hipSuccess) return nullptr;
    void* ptr = nullptr;
    if (hipMalloc(&ptr, size) != hipSuccess) return nullptr;
    return ptr;
}

void hip_free_device(void* ptr, int device) {
    if (!ptr) return;
    if (hipSetDevice(device) != hipSuccess) return;
    (void)hipFree(ptr);
}

void hip_copy_to_device(void* dst, const void* src, size_t size, int device) {
    if (hipSetDevice(device) != hipSuccess) return;
    (void)hipMemcpy(dst, src, size, hipMemcpyHostToDevice);
}

void hip_copy_to_host(void* dst, const void* src, size_t size, int device) {
    if (hipSetDevice(device) != hipSuccess) return;
    (void)hipMemcpy(dst, src, size, hipMemcpyDeviceToHost);
}

void hip_memset_device(void* ptr, int value, size_t size, int device) {
    if (hipSetDevice(device) != hipSuccess) return;
    (void)hipMemset(ptr, value, size);
}

void hip_sync_stream(hipStream_t stream, int device) {
    if (hipSetDevice(device) != hipSuccess) return;
    (void)hipStreamSynchronize(stream);
}

void* hip_allocate_pinned_host(size_t size) {
    void* ptr = nullptr;
    if (hipHostMalloc(&ptr, size, hipHostMallocDefault) != hipSuccess) return nullptr;
    return ptr;
}

void hip_free_pinned_host(void* ptr) {
    if (ptr) (void)hipHostFree(ptr);
}

}


// ----------------------------------------------------------------------------

// SUPPORTED TUPLE DISPATCH
//
// Kernels are instantiated ONLY for the format tuples emitted by the supported
// GpuPrecisionPreset values (fp32 / bf16 / fp16 / mixed_fp8 / fp8), keeping the
// template instantiation count linear instead of a 4^5 combinatorial blowup.
// Any other tuple prints a diagnostic and skips the launch (no silent compute).
// ----------------------------------------------------------------------------

// A tuple is supported iff every family is one of the per-preset combinations.
static inline bool hip_tuple_is_supported(const GpuStorageFormat* f, int n) {
    for (int i = 0; i < n; ++i) {
        if (f[i] != GPU_STORAGE_FP32 && f[i] != GPU_STORAGE_FP16 &&
            f[i] != GPU_STORAGE_BF16 && f[i] != GPU_STORAGE_FP8_E5M2) {
            return false;
        }
    }
    // A uniform preset (all families equal) is always supported.
    bool uniform = true;
    for (int i = 1; i < n; ++i) if (f[i] != f[0]) { uniform = false; break; }
    if (uniform) return true;

    // Otherwise accept only the exact MIXED_COMPACT / FP8_COMPACT tuples.
    // Ordering convention: [regrets, cum, reach, util, leaf].
    if (n == 5) {
        const GpuStorageFormat mixed[5] = {GPU_STORAGE_BF16, GPU_STORAGE_FP8_E5M2, GPU_STORAGE_FP8_E5M2, GPU_STORAGE_BF16, GPU_STORAGE_BF16};
        const GpuStorageFormat fp8[5]   = {GPU_STORAGE_FP8_E5M2, GPU_STORAGE_FP8_E5M2, GPU_STORAGE_FP8_E5M2, GPU_STORAGE_FP16, GPU_STORAGE_FP16};
        bool m = true, p = true;
        for (int i = 0; i < 5; ++i) { if (f[i] != mixed[i]) m = false; if (f[i] != fp8[i]) p = false; }
        if (m || p) return true;
    }
    return false;
}


// ----------------------------------------------------------------------------

// LAUNCHERS

extern "C" {

    const char* hip_describe_unsupported_formats(
            const char* launcher, GpuStorageFormat f0, GpuStorageFormat f1,
            GpuStorageFormat f2, GpuStorageFormat f3, GpuStorageFormat f4,
            char* buf, size_t buf_len) {
        if (!buf || buf_len == 0) return buf;
        snprintf(buf, buf_len,
                 "%s: unsupported precision tuple [%s, %s, %s, %s, %s]; "
                 "supported presets are fp32 / bf16 / fp16 / mixed_fp8 / fp8",
                 launcher ? launcher : "hip_launch",
                 gpuStorageFormatName(f0), gpuStorageFormatName(f1),
                 gpuStorageFormatName(f2), gpuStorageFormatName(f3),
                 gpuStorageFormatName(f4));
        return buf;
    }

    // ------------------------------------------------------------------------
    // TURN-CHUNK BOUNDARY LAUNCHERS (Part 2a)
    // ------------------------------------------------------------------------

    void hip_launch_seed_turn_chunk_reach(
            const GpuState* states, int num_states, int level_start, int level_count,
            int next_level_start, void* regrets, const void* cum_strategies,
            const void* reach_probs_in, void* reach_probs_out, void* turn_chance_reach,
            int range1_size, int range2_size, int turn_card,
            const GpuRangeCard* range_cards_0, const GpuRangeCard* range_cards_1,
            const uint8_t* locked,
            GpuStorageFormat regrets_fmt, GpuStorageFormat cum_fmt, GpuStorageFormat reach_fmt,
            hipStream_t stream) {
        int m = (range1_size > range2_size) ? range1_size : range2_size;
        dim3 blocks(level_count, (m + BLOCK_SIZE - 1) / BLOCK_SIZE);
        dim3 threads(BLOCK_SIZE);

#define TURN_REACH_LAUNCH(R, C, X) \
    hipLaunchKernelGGL((seed_turn_chunk_reach_kernel<R, C, X>), blocks, threads, 0, stream, \
            states, num_states, level_start, level_count, next_level_start, \
            regrets, cum_strategies, reach_probs_in, reach_probs_out, turn_chance_reach, \
            range1_size, range2_size, turn_card, range_cards_0, range_cards_1, locked)

        // Reach capture boundary must always be in FP32 so the turn-chunk
        // handoff is lossless across all 5 precision presets. (regrets, cum,
        // reach_probs_in, reach_probs_out) remain in the preset formats.
        if (regrets_fmt == GPU_STORAGE_FP32 && cum_fmt == GPU_STORAGE_FP32 && reach_fmt == GPU_STORAGE_FP32) {
            TURN_REACH_LAUNCH(GPU_STORAGE_FP32, GPU_STORAGE_FP32, GPU_STORAGE_FP32);
        } else if (regrets_fmt == GPU_STORAGE_FP16 && cum_fmt == GPU_STORAGE_FP16 && reach_fmt == GPU_STORAGE_FP16) {
            TURN_REACH_LAUNCH(GPU_STORAGE_FP16, GPU_STORAGE_FP16, GPU_STORAGE_FP16);
        } else if (regrets_fmt == GPU_STORAGE_BF16 && cum_fmt == GPU_STORAGE_BF16 && reach_fmt == GPU_STORAGE_BF16) {
            TURN_REACH_LAUNCH(GPU_STORAGE_BF16, GPU_STORAGE_BF16, GPU_STORAGE_BF16);
        } else if (regrets_fmt == GPU_STORAGE_BF16 && cum_fmt == GPU_STORAGE_FP8_E5M2 && reach_fmt == GPU_STORAGE_FP8_E5M2) {
            TURN_REACH_LAUNCH(GPU_STORAGE_BF16, GPU_STORAGE_FP8_E5M2, GPU_STORAGE_FP8_E5M2);
        } else if (regrets_fmt == GPU_STORAGE_FP8_E5M2 && cum_fmt == GPU_STORAGE_FP8_E5M2 && reach_fmt == GPU_STORAGE_FP8_E5M2) {
            TURN_REACH_LAUNCH(GPU_STORAGE_FP8_E5M2, GPU_STORAGE_FP8_E5M2, GPU_STORAGE_FP8_E5M2);
        } else {
            char msg[256];
            hip_describe_unsupported_formats("hip_launch_seed_turn_chunk_reach", regrets_fmt, cum_fmt, reach_fmt, cum_fmt, cum_fmt, msg, sizeof(msg));
            fprintf(stderr, "%s\n", msg);
        }
#undef TURN_REACH_LAUNCH
    }

    void hip_launch_accum_turn_chunk_util(
            const GpuState* states, int num_states, int level_start, int level_count,
            const void* leaf_utilities, const void* utilities_in, void* turn_chance_util,
            int next_level_start, int range1_size, int range2_size,
            const GpuRangeCard* range_cards_0, const GpuRangeCard* range_cards_1,
            int turn_card, GpuStorageFormat util_fmt, GpuStorageFormat leaf_fmt,
            hipStream_t stream) {
        int m = (range1_size > range2_size) ? range1_size : range2_size;
        dim3 blocks(level_count, (m + BLOCK_SIZE - 1) / BLOCK_SIZE);
        dim3 threads(BLOCK_SIZE);

#define TURN_UTIL_LAUNCH(U, L) \
    hipLaunchKernelGGL((accum_turn_chunk_util_kernel<U, L>), blocks, threads, 0, stream, \
            states, num_states, level_start, level_count, leaf_utilities, utilities_in, \
            turn_chance_util, next_level_start, range1_size, range2_size, \
            range_cards_0, range_cards_1, turn_card)

        // Support all 5 precision presets: pure FP32/FP16/BF16 plus the mixed
        // util/leaf pairs from MIXED_COMPACT (BF16/BF16) and FP8_COMPACT
        // (FP16/FP16). The util/leaf pair is dispatched directly.
        if (util_fmt == GPU_STORAGE_FP32 && leaf_fmt == GPU_STORAGE_FP32) {
            TURN_UTIL_LAUNCH(GPU_STORAGE_FP32, GPU_STORAGE_FP32);
        } else if (util_fmt == GPU_STORAGE_FP16 && leaf_fmt == GPU_STORAGE_FP16) {
            TURN_UTIL_LAUNCH(GPU_STORAGE_FP16, GPU_STORAGE_FP16);
        } else if (util_fmt == GPU_STORAGE_BF16 && leaf_fmt == GPU_STORAGE_BF16) {
            TURN_UTIL_LAUNCH(GPU_STORAGE_BF16, GPU_STORAGE_BF16);
        } else if (util_fmt == GPU_STORAGE_FP8_E5M2 && leaf_fmt == GPU_STORAGE_FP16) {
            TURN_UTIL_LAUNCH(GPU_STORAGE_FP8_E5M2, GPU_STORAGE_FP16);
        } else if (util_fmt == GPU_STORAGE_FP8_E5M2 && leaf_fmt == GPU_STORAGE_BF16) {
            TURN_UTIL_LAUNCH(GPU_STORAGE_FP8_E5M2, GPU_STORAGE_BF16);
        } else {
            char msg[256];
            hip_describe_unsupported_formats("hip_launch_accum_turn_chunk_util", util_fmt, leaf_fmt, util_fmt, leaf_fmt, util_fmt, msg, sizeof(msg));
            fprintf(stderr, "%s\n", msg);
        }
#undef TURN_UTIL_LAUNCH
    }

    // Capture CHANCE-node reach for a flop turn card into turn_chance_reach by
    // reusing the seed kernel's CHANCE branch (ACTION nodes are ignored because
    // callers pass level ranges containing only the CHANCE node).
    void hip_launch_capture_flop_chance_reach(
            const GpuState* states, int num_states, int level_start, int level_count,
            int next_level_start, void* regrets, const void* cum_strategies,
            const void* reach_probs_in, void* reach_probs_out, void* turn_chance_reach,
            int range1_size, int range2_size, int turn_card,
            const GpuRangeCard* range_cards_0, const GpuRangeCard* range_cards_1,
            const uint8_t* locked,
            GpuStorageFormat regrets_fmt, GpuStorageFormat cum_fmt, GpuStorageFormat reach_fmt,
            hipStream_t stream) {
        hip_launch_seed_turn_chunk_reach(states, num_states, level_start, level_count,
                next_level_start, regrets, cum_strategies, reach_probs_in, reach_probs_out,
                turn_chance_reach, range1_size, range2_size, turn_card,
                range_cards_0, range_cards_1, locked,
                regrets_fmt, cum_fmt, reach_fmt, stream);
    }

    void* hip_get_turn_chance_reach_buffer() { return d_turn_chance_reach; }
    void* hip_get_turn_chance_util_buffer() { return d_turn_chance_util; }
    void hip_set_turn_chance_buffers(void* reach, void* util) {
        d_turn_chance_reach = reach;
        d_turn_chance_util = util;
    }

    // Dispatch macros: instantiate the kernel for a given tuple, or emit a
    // diagnostic and skip. (Kept local to the launchers.)

    void hip_launch_forward_pass(
            const GpuState* states, int num_states, int level_start, int level_count, int next_level_start,
            void* regrets, const void* cum_strategies, const void* reach_probs_in, void* reach_probs_out,
            int range1_size, int range2_size,
            GpuStorageFormat regrets_fmt, GpuStorageFormat cum_fmt, GpuStorageFormat reach_fmt,
            const GpuRangeCard* range_cards_0, const GpuRangeCard* range_cards_1, const uint8_t* locked,
            hipStream_t stream
            ) {
        int m = (range1_size > range2_size) ? range1_size : range2_size;
        dim3 blocks(level_count, (m + BLOCK_SIZE - 1) / BLOCK_SIZE);
        dim3 threads(BLOCK_SIZE);

        // NOTE: no fabricated 5-tuple pre-check here. Forward only stores
        // (regrets, cum, reach); the explicit ladder below validates the exact
        // 3-tuple for every supported preset (incl. mixed_fp8 = BF16/FP8/FP8)
        // and logs a diagnostic in its else branch for unsupported tuples.

#define FWD_LAUNCH(R, C, X) \
    hipLaunchKernelGGL((forward_pass_kernel<R, C, X>), blocks, threads, 0, stream, \
            states, num_states, level_start, level_count, next_level_start, \
            regrets, cum_strategies, reach_probs_in, reach_probs_out, \
            range1_size, range2_size, range_cards_0, range_cards_1, locked)

        if (regrets_fmt == GPU_STORAGE_FP32 && cum_fmt == GPU_STORAGE_FP32 && reach_fmt == GPU_STORAGE_FP32) {
            FWD_LAUNCH(GPU_STORAGE_FP32, GPU_STORAGE_FP32, GPU_STORAGE_FP32);
        } else if (regrets_fmt == GPU_STORAGE_FP16 && cum_fmt == GPU_STORAGE_FP16 && reach_fmt == GPU_STORAGE_FP16) {
            FWD_LAUNCH(GPU_STORAGE_FP16, GPU_STORAGE_FP16, GPU_STORAGE_FP16);
        } else if (regrets_fmt == GPU_STORAGE_BF16 && cum_fmt == GPU_STORAGE_BF16 && reach_fmt == GPU_STORAGE_BF16) {
            FWD_LAUNCH(GPU_STORAGE_BF16, GPU_STORAGE_BF16, GPU_STORAGE_BF16);
        } else if (regrets_fmt == GPU_STORAGE_BF16 && cum_fmt == GPU_STORAGE_FP8_E5M2 && reach_fmt == GPU_STORAGE_FP8_E5M2) {
            FWD_LAUNCH(GPU_STORAGE_BF16, GPU_STORAGE_FP8_E5M2, GPU_STORAGE_FP8_E5M2);
        } else if (regrets_fmt == GPU_STORAGE_FP8_E5M2 && cum_fmt == GPU_STORAGE_FP8_E5M2 && reach_fmt == GPU_STORAGE_FP8_E5M2) {
            FWD_LAUNCH(GPU_STORAGE_FP8_E5M2, GPU_STORAGE_FP8_E5M2, GPU_STORAGE_FP8_E5M2);
        } else {
            char msg[256];
            hip_describe_unsupported_formats("hip_launch_forward_pass", regrets_fmt, cum_fmt, reach_fmt, cum_fmt, cum_fmt, msg, sizeof(msg));
            fprintf(stderr, "%s\n", msg);
        }
#undef FWD_LAUNCH
    }

    void hip_launch_backward_pass(
            const GpuState* states, int num_states, int level_start, int level_count,
            void* regrets, void* cum_strategies,
            const void* reach_probs, const void* leaf_utilities, const void* utilities_in, void* utilities_out, int next_level_start,
            int range1_size, int range2_size,
            const GpuRangeCard* range_cards_0, const GpuRangeCard* range_cards_1,
            const float* dcfr_coeffs,
            GpuStorageFormat regrets_fmt, GpuStorageFormat cum_fmt, GpuStorageFormat reach_fmt,
            GpuStorageFormat util_fmt, GpuStorageFormat leaf_fmt,
            const uint8_t* locked, hipStream_t stream
            ) {
        int m = (range1_size > range2_size) ? range1_size : range2_size;
        dim3 blocks(level_count, (m + BLOCK_SIZE - 1) / BLOCK_SIZE);
        dim3 threads(BLOCK_SIZE);

        GpuStorageFormat t[5] = {regrets_fmt, cum_fmt, reach_fmt, util_fmt, leaf_fmt};
        if (!hip_tuple_is_supported(t, 5)) {
            char msg[256];
            hip_describe_unsupported_formats("hip_launch_backward_pass", regrets_fmt, cum_fmt, reach_fmt, util_fmt, leaf_fmt, msg, sizeof(msg));
            fprintf(stderr, "%s\n", msg);
            return;
        }

#define BWD_LAUNCH(R, C, X, U, L) \
    hipLaunchKernelGGL((backward_pass_kernel<R, C, X, U, L>), blocks, threads, 0, stream, \
            states, num_states, level_start, level_count, \
            regrets, cum_strategies, \
            reach_probs, leaf_utilities, utilities_in, utilities_out, next_level_start, \
            range1_size, range2_size, range_cards_0, range_cards_1, dcfr_coeffs, locked)

        if (regrets_fmt == GPU_STORAGE_FP32 && cum_fmt == GPU_STORAGE_FP32 && reach_fmt == GPU_STORAGE_FP32 && util_fmt == GPU_STORAGE_FP32 && leaf_fmt == GPU_STORAGE_FP32) {
            BWD_LAUNCH(GPU_STORAGE_FP32, GPU_STORAGE_FP32, GPU_STORAGE_FP32, GPU_STORAGE_FP32, GPU_STORAGE_FP32);
        } else if (regrets_fmt == GPU_STORAGE_FP16 && cum_fmt == GPU_STORAGE_FP16 && reach_fmt == GPU_STORAGE_FP16 && util_fmt == GPU_STORAGE_FP16 && leaf_fmt == GPU_STORAGE_FP16) {
            BWD_LAUNCH(GPU_STORAGE_FP16, GPU_STORAGE_FP16, GPU_STORAGE_FP16, GPU_STORAGE_FP16, GPU_STORAGE_FP16);
        } else if (regrets_fmt == GPU_STORAGE_BF16 && cum_fmt == GPU_STORAGE_BF16 && reach_fmt == GPU_STORAGE_BF16 && util_fmt == GPU_STORAGE_BF16 && leaf_fmt == GPU_STORAGE_BF16) {
            BWD_LAUNCH(GPU_STORAGE_BF16, GPU_STORAGE_BF16, GPU_STORAGE_BF16, GPU_STORAGE_BF16, GPU_STORAGE_BF16);
        } else if (regrets_fmt == GPU_STORAGE_BF16 && cum_fmt == GPU_STORAGE_FP8_E5M2 && reach_fmt == GPU_STORAGE_FP8_E5M2 && util_fmt == GPU_STORAGE_BF16 && leaf_fmt == GPU_STORAGE_BF16) {
            BWD_LAUNCH(GPU_STORAGE_BF16, GPU_STORAGE_FP8_E5M2, GPU_STORAGE_FP8_E5M2, GPU_STORAGE_BF16, GPU_STORAGE_BF16);
        } else if (regrets_fmt == GPU_STORAGE_FP8_E5M2 && cum_fmt == GPU_STORAGE_FP8_E5M2 && reach_fmt == GPU_STORAGE_FP8_E5M2 && util_fmt == GPU_STORAGE_FP16 && leaf_fmt == GPU_STORAGE_FP16) {
            BWD_LAUNCH(GPU_STORAGE_FP8_E5M2, GPU_STORAGE_FP8_E5M2, GPU_STORAGE_FP8_E5M2, GPU_STORAGE_FP16, GPU_STORAGE_FP16);
        } else {
            char msg[256];
            hip_describe_unsupported_formats("hip_launch_backward_pass", regrets_fmt, cum_fmt, reach_fmt, util_fmt, leaf_fmt, msg, sizeof(msg));
            fprintf(stderr, "%s\n", msg);
        }
#undef BWD_LAUNCH
    }

    void hip_launch_showdown_pass(
            const GpuState* states, int n_sd,
            const ShowdownPrecalc* showdowns, const GpuShowdownComb* combs,
            const void* reach_probs, void* leaf_utilities,
            int range1_size, int range2_size,
            float win_payoff, float lose_payoff, int level_start,
            GpuStorageFormat reach_fmt, GpuStorageFormat leaf_fmt, hipStream_t stream
            ) {
        if (n_sd <= 0) return;
        int total_tasks = 2 * n_sd;
        dim3 blocks((total_tasks + SD_BLOCK_SIZE - 1) / SD_BLOCK_SIZE);

#define SD_LAUNCH(X, L) \
    hipLaunchKernelGGL((showdown_pass_kernel<X, L>), blocks, SD_BLOCK_SIZE, 0, stream, \
            states, n_sd, showdowns, combs, reach_probs, leaf_utilities, \
            range1_size, range2_size, win_payoff, lose_payoff, level_start)

        if (reach_fmt == GPU_STORAGE_FP32 && leaf_fmt == GPU_STORAGE_FP32) {
            SD_LAUNCH(GPU_STORAGE_FP32, GPU_STORAGE_FP32);
        } else if (reach_fmt == GPU_STORAGE_FP16 && leaf_fmt == GPU_STORAGE_FP16) {
            SD_LAUNCH(GPU_STORAGE_FP16, GPU_STORAGE_FP16);
        } else if (reach_fmt == GPU_STORAGE_BF16 && leaf_fmt == GPU_STORAGE_BF16) {
            SD_LAUNCH(GPU_STORAGE_BF16, GPU_STORAGE_BF16);
        } else if (reach_fmt == GPU_STORAGE_FP8_E5M2 && leaf_fmt == GPU_STORAGE_BF16) {
            SD_LAUNCH(GPU_STORAGE_FP8_E5M2, GPU_STORAGE_BF16);
        } else if (reach_fmt == GPU_STORAGE_FP8_E5M2 && leaf_fmt == GPU_STORAGE_FP16) {
            SD_LAUNCH(GPU_STORAGE_FP8_E5M2, GPU_STORAGE_FP16);
        } else {
            char msg[256];
            hip_describe_unsupported_formats("hip_launch_showdown_pass", reach_fmt, leaf_fmt, reach_fmt, leaf_fmt, reach_fmt, msg, sizeof(msg));
            fprintf(stderr, "%s\n", msg);
        }
#undef SD_LAUNCH
    }

    void hip_launch_terminal_pass(
            const GpuState* states, int num_states, int level_count, int level_start,
            const void* reach_probs, void* leaf_utilities,
            int range1_size, int range2_size,
            const GpuRangeCard* range_cards_0, const GpuRangeCard* range_cards_1,
            const int* p0_to_p1_map, const int* p1_to_p0_map,
            GpuStorageFormat reach_fmt, GpuStorageFormat leaf_fmt, hipStream_t stream
            ) {
        dim3 blocks(level_count);

#define TERM_LAUNCH(X, L) \
    hipLaunchKernelGGL((eval_terminal_nodes_kernel<X, L>), blocks, BLOCK_SIZE, 0, stream, \
            states, num_states, level_start, reach_probs, leaf_utilities, \
            range1_size, range2_size, range_cards_0, range_cards_1, p0_to_p1_map, p1_to_p0_map)

        if (reach_fmt == GPU_STORAGE_FP32 && leaf_fmt == GPU_STORAGE_FP32) {
            TERM_LAUNCH(GPU_STORAGE_FP32, GPU_STORAGE_FP32);
        } else if (reach_fmt == GPU_STORAGE_FP16 && leaf_fmt == GPU_STORAGE_FP16) {
            TERM_LAUNCH(GPU_STORAGE_FP16, GPU_STORAGE_FP16);
        } else if (reach_fmt == GPU_STORAGE_BF16 && leaf_fmt == GPU_STORAGE_BF16) {
            TERM_LAUNCH(GPU_STORAGE_BF16, GPU_STORAGE_BF16);
        } else if (reach_fmt == GPU_STORAGE_FP8_E5M2 && leaf_fmt == GPU_STORAGE_BF16) {
            TERM_LAUNCH(GPU_STORAGE_FP8_E5M2, GPU_STORAGE_BF16);
        } else if (reach_fmt == GPU_STORAGE_FP8_E5M2 && leaf_fmt == GPU_STORAGE_FP16) {
            TERM_LAUNCH(GPU_STORAGE_FP8_E5M2, GPU_STORAGE_FP16);
        } else {
            char msg[256];
            hip_describe_unsupported_formats("hip_launch_terminal_pass", reach_fmt, leaf_fmt, reach_fmt, leaf_fmt, reach_fmt, msg, sizeof(msg));
            fprintf(stderr, "%s\n", msg);
        }
#undef TERM_LAUNCH
    }

}
