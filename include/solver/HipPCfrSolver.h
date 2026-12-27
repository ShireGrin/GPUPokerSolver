#define __HIP_PLATFORM_AMD__ 
#include <hip/hip_runtime_api.h> // Add this include
#pragma once
#include "include/solver/PCfrSolver.h"
#include <include/ranges/PrivateCards.h>
#include <include/compairer/Compairer.h>
#include <include/Deck.h>
#include <include/ranges/RiverRangeManager.h>
#include <include/ranges/PrivateCardsManager.h>
#include <include/trainable/DiscountedCfrTrainable.h>
#include <vector>
#include <memory>
#include <string>
#include <map>
#include <queue>
#include <mutex>
#include <QDebug>

#include "include/solver/GpuTypes.h"
#include "include/solver/GpuLaunchOptions.h"
#include "include/solver/GpuPrecision.h"

class HipPCfrSolver : public PCfrSolver {
    public:
        // Sparse host->device upload of a single locked node's cumulative
        // strategy values (global trainable offset + already-decoded floats).
        struct LockedNodeUpload {
            int global_offset = 0;
            std::vector<float> values;
        };
        HipPCfrSolver(
            std::shared_ptr<GameTree> tree,
            std::vector<PrivateCards> range1,
            std::vector<PrivateCards> range2,
            std::vector<int> initial_board,
            std::shared_ptr<Compairer> compairer,
            Deck deck,
            int iteration_number,
            int print_interval,
            std::string logfile,
            std::string trainer,
            float accuracy,
            bool use_fp16,
            GpuLaunchOptions gpu_launch_options = {},
            GpuPrecisionConfig gpu_precision_config = GpuPrecisionConfig::fromFp16Toggle(true),
            bool gpu_precision_config_set = false,
            int num_threads = 12
        );
        virtual ~HipPCfrSolver();

        void train() override;
        void stop() override;

        // M3: read-only GPU telemetry snapshot (copy-on-read).
        GpuTelemetrySnapshot getGpuTelemetrySnapshot() const override;

        // Solver-aware VRAM estimate mirroring printExpectedVramUsage()'s
        // buffer accounting. Whole-tree (single-GPU) demand plus, when more
        // than one active device is configured, the per-device slice and
        // combined demand. All sizes are bytes.
        struct GpuVramEstimate {
            size_t states_bytes = 0;
            size_t regrets_bytes = 0;
            size_t cum_strategies_bytes = 0;
            size_t locked_bytes = 0;
            size_t reach_bytes = 0;
            size_t utilities_bytes = 0;
            size_t leaf_utilities_bytes = 0;
            size_t showdown_bytes = 0;
            size_t map_bytes = 0;
            size_t total_bytes = 0;          // whole-tree (single-GPU) demand
            int active_device_count = 1;
            std::vector<size_t> per_device_bytes; // slice per active device
            size_t combined_demand_bytes = 0;     // sum of per-device slices
            int turn_chunk_k = 1;
            size_t unchunked_scratch_bytes = 0;
            size_t chunked_scratch_bytes = 0;
        };
        GpuVramEstimate estimateGpuVram() const;

        // Fast O(abstract_tree_nodes) estimate directly from a built GameTree,
        // before any solver exists. Mirrors printExpectedVramUsage()'s buffer
        // accounting and, when active_device_count > 1, partitions BFS levels
        // with the SAME free-VRAM-aware byte-exact helper that
        // computeLevelPartition() uses. `device_free_bytes` (optional) supplies
        // live free VRAM per active device; empty falls back to equal caps.
        static GpuVramEstimate estimateGpuVramForTree(
            const std::shared_ptr<GameTree>& tree,
            int range0_size,
            int range1_size,
            int deck_size,
            int initial_board_size,
            const GpuPrecisionConfig& precision,
            int active_device_count,
            const std::vector<size_t>& device_free_bytes = {});

        // Shared free-VRAM-aware byte-exact contiguous level partition.
        // Returns per-device [level_begin, level_end) splits and, when
        // `out_slice_bytes` is non-null, the exact slice bytes per device.
        struct LevelPartitionInput {
            std::vector<uint64_t> states;     // per-level node count
            std::vector<uint64_t> trainable;  // per-level trainable slots
            std::vector<uint64_t> leaves;     // per-level leaf nodes
            std::vector<uint64_t> showdowns;  // per-level showdowns
            size_t total_node_data_size = 0;
            GpuPrecisionConfig precision = GpuPrecisionConfig::fromFp16Toggle(true);
            size_t showdown_comb_count = 0;
            int active_device_count = 1;
            std::vector<size_t> device_free_bytes; // optional live free bytes
        };
        static void computeFreeVramAwareLevelPartition(
            const LevelPartitionInput& in,
            std::vector<int>& out_level_begin,
            std::vector<int>& out_level_end,
            std::vector<size_t>* out_slice_bytes = nullptr);

        struct AdaptiveTurnChunkDecision {
            int k = 1;
            bool requested_auto = true;
            size_t unchunked_scratch_bytes = 0;
            size_t chunked_scratch_bytes = 0;
        };
        static AdaptiveTurnChunkDecision chooseAdaptiveTurnChunkK(
            size_t persistent_bytes,
            size_t unchunked_scratch_bytes,
            size_t cap95_bytes,
            bool is_flop_tree,
            int active_device_count);

    private:
        void buildGpuStates();
        void buildGpuStatesChunked(int target_chunks);
        void logDetectedGpuDevices();
        void printExpectedVramUsage();
        void setupShowdowns();
        void allocateDeviceMemory();
        // M2a: device selection + contiguous BFS level-range partition helpers.
        void selectActiveDevices();
        void computeLevelPartition();
        void runCfrIteration(int iter);
        // M2a: host-orchestrated multi-device train loop.
        void runMultiDeviceTrain(const std::vector<float>& root_reach_probs);
        // M2b: capture one forward + one backward graph per device for the
        // multi-device path. Returns true only if ALL devices captured both
        // graphs; on failure partially created graphs are destroyed.
        bool captureMultiDeviceGraphs();
        // Uploads sparse locked-node cumulative strategies (see LockedNodeUpload).
        void uploadLockedNodes(const std::vector<LockedNodeUpload>& uploads);
        void freeDeviceMemory();
        void syncStrategiesToCpuTree();
        void calculateEvs();

        bool use_fp16 = true;
        // Centralized storage-format configuration derived from use_fp16.
        // This is a PREPARATION abstraction: every allocation/copy/memset uses
        // these per-family formats instead of ad-hoc sizeof formulas.
        GpuPrecisionConfig precision_;
        GpuPrecisionPreset precision_preset_ = GpuPrecisionPreset::FP16;

        // M3b: explicit GPU launch mode/device-count selection.
        GpuLaunchOptions gpu_launch_options_;

        // Flat state and memory maps
        std::vector<GpuState> h_states;

        // Maps (ActionNode pointer, deal_id) -> state index
        std::map<std::pair<ActionNode*, int>, int> action_state_map;

        // Total size of regrets/strategies flat buffer
        int total_trainable_size = 0;

        // Level tracking for graph execution
        std::vector<std::pair<int, int>> h_levels; // {start_idx, num_nodes}
        int num_levels = 0;

        // Host memory: only the compact lock bitmap is kept on the host.
        // Regrets/cumulative strategies live exclusively on the device and are
        // zero-initialized via hip_memset_device (all supported GPU formats
        // encode 0.0f as all-zero bytes). Locked nodes are uploaded sparsely.
        std::vector<uint8_t> h_locked;

        // M1: per-device buffers. M1 uses exactly one entry (device_id 0);
        // M2 will add one entry per participating GPU and slice level ranges
        // across them with host-staged boundary exchange.
        struct DeviceBuffers {
            int device_id = 0;
            // M2a: contiguous BFS level-range partition metadata + local slab
            // rebasing bases. For the single-device path these mirror the whole
            // tree (level_begin=0, level_end=num_levels, state_base=0, ...).
            int level_begin = 0;          // first owned BFS level (inclusive)
            int level_end = 0;            // one past last owned BFS level (exclusive)
            int state_base = 0;           // global h_levels[level_begin].first
            int local_state_count = 0;    // owned levels + next-level HALO (0 if last)
            int owned_state_end = 0;      // state_base + owned (non-halo) states
            int trainable_base = 0;       // global trainable offset base for local slab
            int local_trainable_size = 0; // number of trainable slots owned
            int leaf_base = 0;            // global leaf index base for local slab
            int local_leaf_count = 0;     // contiguous global leaves covered locally
            int local_max_level_size = 0; // max level size over owned + halo levels
            int sd_base = 0;              // global showdown index base
            int sd_count = 0;             // number of showdowns owned
            // Boundary-exchange (host-staged) bookkeeping.
            int next_level_count = 0;     // rows to receive from upstream device
            bool has_halo = false;        // owns a next-level HALO slice
            bool is_last_device = false;  // owns the last BFS level
            GpuState* d_states = nullptr;
            void* d_regrets = nullptr;         // float* or __half*
            void* d_cum_strategies = nullptr;  // float* or __half*
            uint8_t* d_locked = nullptr;
            // Part 1: reach and utility ping-pong buffers alias two shared
            // scratch allocations sized max(reach_bytes, util_bytes).
            void* d_scratch_a = nullptr;
            void* d_scratch_b = nullptr;
            void* d_reach_probs_in = nullptr;
            void* d_root_reach_probs = nullptr;
            void* d_reach_probs_out = nullptr;
            void* d_leaf_utilities = nullptr;
            void* d_utilities_in = nullptr;
            void* d_utilities_out = nullptr;
            // Part 2: tiny turn-chunking boundary buffers (allocated only when K > 1).
            void* d_flop_leaf_utilities = nullptr;
            void* d_turn_chance_reach = nullptr;
            float* d_turn_chance_util = nullptr;
            TurnChunkSpan* d_chunk_spans = nullptr;
            int* d_level_starts = nullptr;
            int* d_level_counts = nullptr;
            float* d_dcfr_coeffs = nullptr;   // [alpha_coef, strategy_coef]
            ShowdownPrecalc* d_showdowns = nullptr;
            GpuShowdownComb* d_showdown_combs = nullptr;
            GpuRangeCard* d_range_cards_0 = nullptr;
            GpuRangeCard* d_range_cards_1 = nullptr;
            int* d_p0_to_p1_map = nullptr;
            int* d_p1_to_p0_map = nullptr;
            hipStream_t stream = nullptr;
            // M1 single-device whole-tree graph (unchanged).
            hipGraph_t graph = nullptr;
            hipGraphExec_t graph_exec = nullptr;
            bool graph_created = false;
            // M2b: multi-device per-device forward/backward graphs.
            hipGraph_t graph_forward = nullptr;
            hipGraphExec_t graph_forward_exec = nullptr;
            bool graph_forward_created = false;
            hipGraph_t graph_backward = nullptr;
            hipGraphExec_t graph_backward_exec = nullptr;
            bool graph_backward_created = false;
            // Fixed boundary endpoints (set after capture ping-pong parity).
            void* d_reach_boundary = nullptr;
            void* d_utilities_boundary = nullptr;
        };

        int total_leaf_nodes = 0;
        std::vector<std::pair<int, int>> h_sd_levels; // {sd_start, sd_count} per level

        // Part 2: 3-phase adaptive turn-chunked layout (active on single-GPU flop trees when K > 1).
        struct TurnChunk {
            std::vector<std::pair<int, int>> levels;    // {start_idx, count}
            std::vector<std::pair<int, int>> sd_levels; // {sd_start, sd_count}
            int leaf_count = 0;
            int span_offset = 0;
            int span_count = 0;
        };
        bool use_turn_chunking_ = false;
        int flop_leaf_count_ = 0;
        int max_chunk_leaf_count_ = 0;
        int num_turn_chances_ = 0;
        std::vector<std::pair<int, int>> h_flop_levels_;
        std::vector<std::pair<int, int>> h_flop_sd_levels_;
        std::vector<TurnChunk> turn_chunks_;
        std::vector<TurnChunkSpan> h_chunk_spans_;

        std::vector<ShowdownPrecalc> h_showdowns;
        std::vector<GpuShowdownComb> h_showdown_combs;

        // M1: single device; M2 will partition levels across devices.
        std::vector<DeviceBuffers> device_buffers;
        int active_device_count = 1;
        AdaptiveTurnChunkDecision turn_chunk_decision_;

        // M3: read-only telemetry snapshot state (copy-on-read, mutex guarded).
        void refreshGpuTelemetrySnapshot(bool query_vram);
        mutable std::mutex telemetry_mutex;
        GpuTelemetrySnapshot telemetry_snapshot;
        bool telemetry_multi_gpu_requested = false;
        int telemetry_visible_device_count = 0;
        std::string telemetry_fallback_reason;

};
