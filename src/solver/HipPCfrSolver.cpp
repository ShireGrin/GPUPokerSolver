#define __HIP_PLATFORM_AMD__ 
#include <hip/hip_runtime.h>
#include "include/solver/HipPCfrSolver.h"
#include <include/solver/BestResponse.h>
#include <include/nodes/ActionNode.h>
#include <include/nodes/ChanceNode.h>
#include <include/nodes/ShowdownNode.h>
#include <include/nodes/TerminalNode.h>
#include <include/tools/utils.h>
#include <include/tools/half-1-12-0.h>
#include <iostream>
#include <stdexcept>
#include <algorithm>
#include <cmath>
#include <cstring>
#include <chrono>
#include <iomanip>
#include <thread>
#include <unordered_map>
#include <include/solver/HipSymbols.h>
#include <cstdlib>

namespace {

bool parseTurnChunkEnv(int& outK, bool& outAuto) {
    outK = 1;
    outAuto = true;
    const char* env = std::getenv("GPUPOKER_TURN_CHUNKS");
    if (!env || env[0] == '\0') return false;
    std::string val(env);
    std::string lower = val;
    std::transform(lower.begin(), lower.end(), lower.begin(),
                   [](unsigned char c) { return (char)std::tolower(c); });
    if (lower == "auto") {
        outAuto = true;
        return true;
    }
    char* end = nullptr;
    long parsed = std::strtol(val.c_str(), &end, 10);
    if (end && *end == '\0' && parsed >= 1 && parsed <= 49) {
        outK = (int)parsed;
        outAuto = false;
        return true;
    }
    return false;
}

size_t ceilDivSize(size_t num, size_t den) {
    if (den == 0) return num;
    return (num + den - 1) / den;
}

} // namespace

HipPCfrSolver::AdaptiveTurnChunkDecision HipPCfrSolver::chooseAdaptiveTurnChunkK(
    size_t persistent_bytes,
    size_t unchunked_scratch_bytes,
    size_t cap95_bytes,
    bool is_flop_tree,
    int active_device_count)
{
    AdaptiveTurnChunkDecision dec;
    dec.unchunked_scratch_bytes = unchunked_scratch_bytes;
    dec.chunked_scratch_bytes = unchunked_scratch_bytes;
    dec.requested_auto = true;
    dec.k = 1;

    int envK = 1;
    bool envAuto = true;
    if (parseTurnChunkEnv(envK, envAuto)) {
        dec.requested_auto = envAuto;
        if (!envAuto) {
            dec.k = envK;
            dec.chunked_scratch_bytes = ceilDivSize(unchunked_scratch_bytes, (size_t)dec.k);
            return dec;
        }
    }

    if (!is_flop_tree || active_device_count > 1) {
        dec.k = 1;
        dec.chunked_scratch_bytes = unchunked_scratch_bytes;
        return dec;
    }

    const size_t two_gib = (size_t)2 * 1024 * 1024 * 1024;
    const double persistent_d = (double)persistent_bytes;
    const double unchunked_d = (double)unchunked_scratch_bytes;
    const double cap_d = (double)cap95_bytes;
    if (persistent_d + unchunked_d <= cap_d * 0.85 && unchunked_scratch_bytes <= two_gib) {
        dec.k = 1;
        dec.chunked_scratch_bytes = unchunked_scratch_bytes;
        return dec;
    }

    static const int candidates[] = {2, 4, 7, 10, 14, 25, 49};
    for (int k : candidates) {
        size_t chunked = ceilDivSize(unchunked_scratch_bytes, (size_t)k);
        if (persistent_d + (double)chunked * 1.08 <= cap_d) {
            dec.k = k;
            dec.chunked_scratch_bytes = chunked;
            return dec;
        }
    }
    dec.k = 49;
    dec.chunked_scratch_bytes = ceilDivSize(unchunked_scratch_bytes, (size_t)49);
    return dec;
}

HipPCfrSolver::HipPCfrSolver(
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
        GpuLaunchOptions gpu_launch_options,
        GpuPrecisionConfig gpu_precision_config,
        bool gpu_precision_config_set,
        int num_threads
        )
    : PCfrSolver(
                tree, range1, range2, initial_board, compairer, deck,
                iteration_number, false/*debug*/, print_interval, logfile, trainer,
                Solver::MonteCarolAlg::NONE, 0/*warmup*/, accuracy,
                true/*use_isomorphism*/,
                // Compact GPU presets (fp16/bf16/fp8/mixed) also use compact
                // half-float trainables on the CPU tree.
                ((use_fp16 || (gpu_precision_config_set && gpu_precision_config.preset != GpuPrecisionPreset::FP32)) ? 2 : 0),
                std::max(1, num_threads)
                )
{

    this->use_fp16 = use_fp16;
    if (gpu_precision_config_set) {
        this->precision_ = gpu_precision_config;
        this->precision_preset_ = gpu_precision_config.preset;
    } else {
        this->precision_ = GpuPrecisionConfig::fromFp16Toggle(use_fp16);
        this->precision_preset_ = use_fp16 ? GpuPrecisionPreset::FP16 : GpuPrecisionPreset::FP32;
    }
    this->gpu_launch_options_ = gpu_launch_options;

    // Determine active GPU count and adaptive turn-chunk count K BEFORE
    // building GPU states so the state layout matches the estimator's decision.
    selectActiveDevices();
    {
        std::vector<size_t> free_bytes;
        if (!device_buffers.empty()) {
            size_t fb = 0, tb = 0;
            if (hip_get_device_mem_info(device_buffers[0].device_id, &fb, &tb) && fb > 0) {
                free_bytes.push_back(fb);
            }
        }
        GpuVramEstimate pre_est = estimateGpuVramForTree(
            tree,
            (int)ranges[0].size(),
            (int)ranges[1].size(),
            (int)deck.getCards().size(),
            (int)initial_board.size(),
            this->precision_,
            active_device_count,
            free_bytes);
        turn_chunk_decision_.k = pre_est.turn_chunk_k;
        turn_chunk_decision_.unchunked_scratch_bytes = pre_est.unchunked_scratch_bytes;
        turn_chunk_decision_.chunked_scratch_bytes = pre_est.chunked_scratch_bytes;
        int envK = 1;
        bool envAuto = true;
        parseTurnChunkEnv(envK, envAuto);
        turn_chunk_decision_.requested_auto = envAuto;
    }

    // Build flat GPU state representations (unchunked or 3-phase turn-chunked)
    if (turn_chunk_decision_.k > 1 && initial_board.size() == 3 && active_device_count == 1) {
        buildGpuStatesChunked(turn_chunk_decision_.k);
    } else {
        turn_chunk_decision_.k = 1;
        buildGpuStates();
    }

    // Prepare showdown indexes
    setupShowdowns();

    // Allocate VRAM. If any allocation step throws (e.g. a VRAM guard in
    // printExpectedVramUsage), release any partially allocated device/pinned
    // memory before propagating so we never leak or double-free.
    try {
        allocateDeviceMemory();
    } catch (...) {
        freeDeviceMemory();
        throw;
    }
}

HipPCfrSolver::~HipPCfrSolver() {
    freeDeviceMemory();
}

void reportGpuMemory(const std::string& label) {
    size_t free_bytes = 0;
    size_t total_bytes = 0;

    hipError_t err = hipMemGetInfo(&free_bytes, &total_bytes);
    if (err != hipSuccess) {
        std::cerr << "Failed to get memory info: " << hipGetErrorString(err) << "\n";
        return;
    }

    double free_gb = static_cast<double>(free_bytes) / (1024.0 * 1024.0 * 1024.0);
    double total_gb = static_cast<double>(total_bytes) / (1024.0 * 1024.0 * 1024.0);
    double used_gb = total_gb - free_gb;

    qDebug().noquote() << "[" << label << "] VRAM Usage: " 
        << used_gb << " GB Used / " 
        << total_gb << " GB Total (" 
        << free_gb << " GB Free)\n";
}

struct BFSNode {
    std::shared_ptr<GameTreeNode> node;
    int deal_id;
    int parent_idx;
    int action_idx;
    int my_state_idx;
};

void HipPCfrSolver::buildGpuStates() {
    h_states.clear();
    action_state_map.clear();
    total_trainable_size = 0;
    total_leaf_nodes = 0;
    h_levels.clear();

    std::queue<BFSNode> q;

    // Create root state placeholder
    h_states.push_back(GpuState());
    q.push({tree->getRoot(), 0, -1, 0, 0});

    while (!q.empty()) {
        int level_size = q.size();
        int level_start = q.front().my_state_idx;
        h_levels.push_back({level_start, level_size});

        for (int q_idx = 0; q_idx < level_size; ++q_idx) {
            BFSNode current = q.front();
            q.pop();

            auto node = current.node;
            int my_idx = current.my_state_idx;

            GpuState state;
            int node_type = (int)node->getType();
            int player = -1;
            int action_count = 0;
            int turn_card = -1;
            int river_card = -1;
            state.deal_id = current.deal_id;
            state.parent_idx = current.parent_idx;
            state.action_idx_in_parent = current.action_idx;
            state.trainable_offset = -1;
            state.range_size = 0;
            state.pot = (float)node->getPot();
            state.child_start_idx = -1;

            int card_num = deck.getCards().size();
            if (current.deal_id > 0 && current.deal_id <= card_num) {
                int turn_card_idx = current.deal_id - 1;
                turn_card = deck.getCards()[turn_card_idx].getCardInt();
            } else if (current.deal_id > card_num) {
                int c_deal = current.deal_id - (1 + card_num);
                int turn_card_idx = c_deal / card_num;
                int river_card_idx = c_deal % card_num;
                turn_card = deck.getCards()[turn_card_idx].getCardInt();
                river_card = deck.getCards()[river_card_idx].getCardInt();
            }
            turn_card = turn_card;
            river_card = river_card;

            if (node->getType() == GameTreeNode::ACTION) {
                auto action_node = std::dynamic_pointer_cast<ActionNode>(node);
                player = action_node->getPlayer();
                action_count = action_node->getChildrens().size();
                state.range_size = ranges[player].size();

                state.trainable_offset = total_trainable_size;
                total_trainable_size += action_count * state.range_size;

                action_state_map[{action_node.get(), current.deal_id}] = my_idx;

                auto& children = action_node->getChildrens();
                if (!children.empty()) {
                    state.child_start_idx = h_states.size(); // Next slots reserved for children
                    for (size_t i = 0; i < children.size(); ++i) {
                        int child_idx = h_states.size();
                        h_states.push_back(GpuState()); // Reserve contiguous space
                        q.push({children[i], current.deal_id, my_idx, (int)i, child_idx});
                    }
                }
            } else if (node->getType() == GameTreeNode::CHANCE) {
                auto chance_node = std::dynamic_pointer_cast<ChanceNode>(node);
                auto& chance_cards = chance_node->getCards();
                auto child = chance_node->getChildren();

                int card_num = deck.getCards().size();

                std::vector<std::pair<int, int>> valid_children; // <card_idx, new_deal_id>

                for (size_t c = 0; c < chance_cards.size(); ++c) {
                    Card card = chance_cards[c];
                    uint64_t card_long = Card::boardInt2long(card.getCardInt());

                    uint64_t parent_board_long = initial_board_long;
                    if (current.deal_id > 0 && current.deal_id <= card_num) {
                        // Turn to River: Walk up to find the parent ChanceNode that dealt the Turn card
                        std::shared_ptr<ChanceNode> parent_chance = nullptr;
                        auto p = current.node->getParent();
                        while (p) {
                            parent_chance = std::dynamic_pointer_cast<ChanceNode>(p);
                            if (parent_chance) break;
                            p = p->getParent();
                        }
                        if (!parent_chance) {
                            throw std::runtime_error("Could not find Turn ChanceNode parent!");
                        }
                        int turn_c = current.deal_id - 1;
                        Card turn_card = parent_chance->getCards()[turn_c];
                        parent_board_long |= Card::boardInt2long(turn_card.getCardInt());
                    }

                    if (Card::boardsHasIntercept(card_long, parent_board_long)) continue;

                    int new_deal_id = 0;
                    if (current.deal_id == 0) {
                        new_deal_id = c + 1;
                    } else if (current.deal_id > 0 && current.deal_id <= card_num) {
                        int turn_card_idx = current.deal_id - 1;
                        new_deal_id = card_num * turn_card_idx + c + (1 + card_num);
                    } else {
                        throw std::runtime_error("deal_id out of range in buildGpuStates");
                    }
                    valid_children.push_back({c, new_deal_id});
                }

                action_count = valid_children.size(); // Pass exact valid child count to GPU

                if (!valid_children.empty()) {
                    state.child_start_idx = h_states.size();
                    for (size_t i = 0; i < valid_children.size(); ++i) {
                        int child_idx = h_states.size();
                        h_states.push_back(GpuState());
                        q.push({child, valid_children[i].second, my_idx, (int)i, child_idx});
                    }
                }
            } else if (node->getType() == GameTreeNode::TERMINAL) {
                auto terminal_node = std::dynamic_pointer_cast<TerminalNode>(node);
                auto payoffs = terminal_node->get_payoffs();
                if (payoffs[0] < 0) {
                    player = 0; // Player 0 folded
                    state.pot = (float)-payoffs[0];
                } else {
                    player = 1; // Player 1 folded
                    state.pot = (float)-payoffs[1];
                }
            }

            if (node_type == (int)GameTreeNode::TERMINAL || node_type == (int)GameTreeNode::SHOWDOWN) {
                state.child_start_idx = this->total_leaf_nodes++;
            }


            uint32_t packed = 0;
            packed |= (node_type & 0x3);
            packed |= ((player + 1) & 0x3) << 2;
            packed |= (action_count & 0xFF) << 4;
            packed |= ((turn_card == -1 ? 127 : turn_card) & 0x7F) << 12;
            packed |= ((river_card == -1 ? 127 : river_card) & 0x7F) << 19;
            state.packed = packed;
            
            // Save the fully configured state into its reserved slot
            h_states[my_idx] = state;
        } // end for loop over level elements
    }
    num_levels = h_levels.size();

    // No whole-tree host regrets/cum buffers: the device buffers are zeroed via
    // hip_memset_device and locked nodes are uploaded sparsely in train().
    h_locked.resize((total_trainable_size + 7) / 8, 0);
}

void HipPCfrSolver::buildGpuStatesChunked(int target_chunks) {
    h_states.clear();
    action_state_map.clear();
    total_trainable_size = 0;
    total_leaf_nodes = 0;
    h_levels.clear();
    use_turn_chunking_ = false;
    flop_leaf_count_ = 0;
    max_chunk_leaf_count_ = 0;
    num_turn_chances_ = 0;
    h_flop_levels_.clear();
    h_flop_sd_levels_.clear();
    turn_chunks_.clear();
    h_chunk_spans_.clear();

    struct TurnChanceEntry {
        int flop_state_idx = -1;
        int turn_chance_idx = 0;
        std::shared_ptr<GameTreeNode> child_node;
        std::vector<std::pair<int, int>> valid_children; // <card_idx, new_deal_id>
    };
    std::vector<TurnChanceEntry> turn_chances;

    const int card_num = (int)deck.getCards().size();

    // Helper to finalize a single BFS node in either Phase 0 (flop) or Phase 1 (chunk k).
    auto processBfsQueue = [&](
            std::queue<BFSNode>& q,
            std::vector<std::pair<int, int>>& out_levels,
            int& out_leaf_counter,
            bool defer_flop_turn_chances) {
        while (!q.empty()) {
            int level_size = (int)q.size();
            int level_start = q.front().my_state_idx;
            out_levels.push_back({level_start, level_size});

            for (int q_idx = 0; q_idx < level_size; ++q_idx) {
                BFSNode current = q.front();
                q.pop();

                auto node = current.node;
                int my_idx = current.my_state_idx;

                GpuState state;
                int node_type = (int)node->getType();
                int player = -1;
                int action_count = 0;
                int turn_card = -1;
                int river_card = -1;
                state.deal_id = current.deal_id;
                state.parent_idx = current.parent_idx;
                state.action_idx_in_parent = current.action_idx;
                state.trainable_offset = -1;
                state.range_size = 0;
                state.pot = (float)node->getPot();
                state.child_start_idx = -1;

                if (current.deal_id > 0 && current.deal_id <= card_num) {
                    int turn_card_idx = current.deal_id - 1;
                    turn_card = deck.getCards()[turn_card_idx].getCardInt();
                } else if (current.deal_id > card_num) {
                    int c_deal = current.deal_id - (1 + card_num);
                    int turn_card_idx = c_deal / card_num;
                    int river_card_idx = c_deal % card_num;
                    turn_card = deck.getCards()[turn_card_idx].getCardInt();
                    river_card = deck.getCards()[river_card_idx].getCardInt();
                }

                if (node->getType() == GameTreeNode::ACTION) {
                    auto action_node = std::dynamic_pointer_cast<ActionNode>(node);
                    player = action_node->getPlayer();
                    action_count = (int)action_node->getChildrens().size();
                    state.range_size = (int)ranges[player].size();

                    state.trainable_offset = total_trainable_size;
                    total_trainable_size += action_count * state.range_size;

                    action_state_map[{action_node.get(), current.deal_id}] = my_idx;

                    auto& children = action_node->getChildrens();
                    if (!children.empty()) {
                        state.child_start_idx = (int)h_states.size();
                        for (size_t i = 0; i < children.size(); ++i) {
                            int child_idx = (int)h_states.size();
                            h_states.push_back(GpuState());
                            q.push({children[i], current.deal_id, my_idx, (int)i, child_idx});
                        }
                    }
                } else if (node->getType() == GameTreeNode::CHANCE) {
                    auto chance_node = std::dynamic_pointer_cast<ChanceNode>(node);
                    auto& chance_cards = chance_node->getCards();
                    auto child = chance_node->getChildren();

                    std::vector<std::pair<int, int>> valid_children;
                    for (size_t c = 0; c < chance_cards.size(); ++c) {
                        Card card = chance_cards[c];
                        uint64_t card_long = Card::boardInt2long(card.getCardInt());

                        uint64_t parent_board_long = initial_board_long;
                        if (current.deal_id > 0 && current.deal_id <= card_num) {
                            std::shared_ptr<ChanceNode> parent_chance = nullptr;
                            auto p = current.node->getParent();
                            while (p) {
                                parent_chance = std::dynamic_pointer_cast<ChanceNode>(p);
                                if (parent_chance) break;
                                p = p->getParent();
                            }
                            if (!parent_chance) {
                                throw std::runtime_error("Could not find Turn ChanceNode parent!");
                            }
                            int turn_c = current.deal_id - 1;
                            Card tcard = parent_chance->getCards()[turn_c];
                            parent_board_long |= Card::boardInt2long(tcard.getCardInt());
                        }

                        if (Card::boardsHasIntercept(card_long, parent_board_long)) continue;

                        int new_deal_id = 0;
                        if (current.deal_id == 0) {
                            new_deal_id = (int)c + 1;
                        } else if (current.deal_id > 0 && current.deal_id <= card_num) {
                            int turn_card_idx = current.deal_id - 1;
                            new_deal_id = card_num * turn_card_idx + (int)c + (1 + card_num);
                        } else {
                            throw std::runtime_error("deal_id out of range in buildGpuStatesChunked");
                        }
                        valid_children.push_back({(int)c, new_deal_id});
                    }

                    action_count = (int)valid_children.size();

                    if (defer_flop_turn_chances && current.deal_id == 0) {
                        TurnChanceEntry entry;
                        entry.flop_state_idx = my_idx;
                        entry.turn_chance_idx = (int)turn_chances.size();
                        entry.child_node = child;
                        entry.valid_children = std::move(valid_children);
                        state.child_start_idx = entry.turn_chance_idx;
                        turn_chances.push_back(std::move(entry));
                    } else if (!valid_children.empty()) {
                        state.child_start_idx = (int)h_states.size();
                        for (size_t i = 0; i < valid_children.size(); ++i) {
                            int child_idx = (int)h_states.size();
                            h_states.push_back(GpuState());
                            q.push({child, valid_children[i].second, my_idx, (int)i, child_idx});
                        }
                    }
                } else if (node->getType() == GameTreeNode::TERMINAL) {
                    auto terminal_node = std::dynamic_pointer_cast<TerminalNode>(node);
                    auto payoffs = terminal_node->get_payoffs();
                    if (payoffs[0] < 0) {
                        player = 0;
                        state.pot = (float)-payoffs[0];
                    } else {
                        player = 1;
                        state.pot = (float)-payoffs[1];
                    }
                }

                if (node_type == (int)GameTreeNode::TERMINAL || node_type == (int)GameTreeNode::SHOWDOWN) {
                    state.child_start_idx = out_leaf_counter++;
                }

                uint32_t packed = 0;
                packed |= (node_type & 0x3);
                packed |= ((player + 1) & 0x3) << 2;
                packed |= (action_count & 0xFF) << 4;
                packed |= ((turn_card == -1 ? 127 : turn_card) & 0x7F) << 12;
                packed |= ((river_card == -1 ? 127 : river_card) & 0x7F) << 19;
                state.packed = packed;

                h_states[my_idx] = state;
            }
        }
    };

    // Phase 0: Flop-only BFS (deal_id == 0), capturing flop->turn CHANCE nodes.
    std::queue<BFSNode> q_flop;
    h_states.push_back(GpuState());
    q_flop.push({tree->getRoot(), 0, -1, 0, 0});
    processBfsQueue(q_flop, h_flop_levels_, flop_leaf_count_, true);

    if (turn_chances.empty()) {
        // Degenerate flop tree with no turn transitions: fall back to unchunked.
        turn_chunk_decision_.k = 1;
        buildGpuStates();
        return;
    }

    num_turn_chances_ = (int)turn_chances.size();
    int max_valid_turns = 0;
    for (const auto& tc : turn_chances) {
        if ((int)tc.valid_children.size() > max_valid_turns) {
            max_valid_turns = (int)tc.valid_children.size();
        }
    }
    int K = std::max(1, std::min(target_chunks, std::max(1, max_valid_turns)));
    if (K <= 1) {
        turn_chunk_decision_.k = 1;
        buildGpuStates();
        return;
    }
    turn_chunk_decision_.k = K;
    use_turn_chunking_ = true;

    // Phase 1: Build K disjoint turn chunks; each chunk resets its local leaf
    // counter to 0 so all K chunks reuse one Kx-smaller d_leaf_utilities buffer.
    turn_chunks_.resize(K);
    for (int k = 0; k < K; ++k) {
        TurnChunk& chunk = turn_chunks_[k];
        chunk.span_offset = (int)h_chunk_spans_.size();
        std::queue<BFSNode> q_chunk;
        int l0_offset = 0;

        for (const auto& tc : turn_chances) {
            int n_valid = (int)tc.valid_children.size();
            int c_begin = (n_valid * k) / K;
            int c_end = (n_valid * (k + 1)) / K;
            int count = c_end - c_begin;
            if (count <= 0) continue;

            TurnChunkSpan span;
            span.turn_chance_idx = tc.turn_chance_idx;
            span.level0_offset = l0_offset;
            span.count = count;
            span.valid_turn_count = n_valid;
            h_chunk_spans_.push_back(span);

            for (int j = c_begin; j < c_end; ++j) {
                int child_idx = (int)h_states.size();
                h_states.push_back(GpuState());
                q_chunk.push({tc.child_node, tc.valid_children[j].second, tc.flop_state_idx, j, child_idx});
                ++l0_offset;
            }
        }
        chunk.span_count = (int)h_chunk_spans_.size() - chunk.span_offset;
        chunk.leaf_count = 0;
        processBfsQueue(q_chunk, chunk.levels, chunk.leaf_count, false);
        if (chunk.leaf_count > max_chunk_leaf_count_) {
            max_chunk_leaf_count_ = chunk.leaf_count;
        }
    }

    // Populate flat h_levels so max_level_size / VRAM accounting see exact
    // chunked per-level dimensions automatically.
    h_levels.clear();
    for (const auto& lv : h_flop_levels_) h_levels.push_back(lv);
    for (const auto& chunk : turn_chunks_) {
        for (const auto& lv : chunk.levels) h_levels.push_back(lv);
    }
    num_levels = (int)h_levels.size();
    total_leaf_nodes = std::max(flop_leaf_count_, max_chunk_leaf_count_);

    h_locked.resize((total_trainable_size + 7) / 8, 0);
}

void HipPCfrSolver::setupShowdowns() {
    h_showdowns.clear();
    h_showdown_combs.clear();
    h_sd_levels.clear();
    h_flop_sd_levels_.clear();
    for (auto& chunk : turn_chunks_) {
        chunk.sd_levels.clear();
    }

    struct CacheEntry { int p_start, o_start, p_size, o_size; };
    std::unordered_map<uint64_t, CacheEntry> board_to_comb_starts;

    for (size_t L = 0; L < h_levels.size(); ++L) {
        int level_start = h_levels[L].first;
        int level_size = h_levels[L].second;
        int sd_start = h_showdowns.size();
        int sd_count = 0;

        for (int i = level_start; i < level_start + level_size; ++i) {
            if (unpack_node_type(h_states[i].packed) == (int)GameTreeNode::SHOWDOWN) {
                int deal = h_states[i].deal_id;

                // Reconstruct board for this deal combination
                uint64_t board_long = initial_board_long;
                int card_num = deck.getCards().size();

                // Extract Turn & River card indexes from deal ID
                if (deal > 0 && deal <= card_num) {
                    int turn_card_idx = deal - 1;
                    board_long |= Card::boardInt2long(deck.getCards()[turn_card_idx].getCardInt());
                } else if (deal > card_num) {
                    int c_deal = deal - (1 + card_num);
                    int turn_card_idx = c_deal / card_num;
                    int river_card_idx = c_deal % card_num;
                    board_long |= Card::boardInt2long(deck.getCards()[turn_card_idx].getCardInt());
                    board_long |= Card::boardInt2long(deck.getCards()[river_card_idx].getCardInt());
                }

                ShowdownPrecalc calc;
                calc.state_idx = i;
                
                auto cache_it = board_to_comb_starts.find(board_long);
                if (cache_it != board_to_comb_starts.end()) {
                    calc.player_comb_start = cache_it->second.p_start;
                    calc.oppo_comb_start = cache_it->second.o_start;
                    calc.player_size = cache_it->second.p_size;
                    calc.oppo_size = cache_it->second.o_size;
                } else {
                    // Get river combos sorted by rank
                    auto& oop_private_cards = ranges[0];
                    auto& ip_private_cards = ranges[1];

                    auto oop_combs = rrm.getRiverCombos(0, oop_private_cards, board_long);
                    auto ip_combs = rrm.getRiverCombos(1, ip_private_cards, board_long);

                    calc.player_size = oop_combs.size();
                    calc.oppo_size = ip_combs.size();
                    calc.player_comb_start = h_showdown_combs.size();

                    for (const auto& comb : oop_combs) {
                        GpuShowdownComb gpu_comb;
                        gpu_comb.reach_prob_index = comb.reach_prob_index;
                        gpu_comb.rank = comb.rank;
                        gpu_comb.card1 = comb.private_cards.card1;
                        gpu_comb.card2 = comb.private_cards.card2;
                        h_showdown_combs.push_back(gpu_comb);
                    }

                    calc.oppo_comb_start = h_showdown_combs.size();
                    for (const auto& comb : ip_combs) {
                        GpuShowdownComb gpu_comb;
                        gpu_comb.reach_prob_index = comb.reach_prob_index;
                        gpu_comb.rank = comb.rank;
                        gpu_comb.card1 = comb.private_cards.card1;
                        gpu_comb.card2 = comb.private_cards.card2;
                        h_showdown_combs.push_back(gpu_comb);
                    }
                    
                    board_to_comb_starts[board_long] = {calc.player_comb_start, calc.oppo_comb_start, calc.player_size, calc.oppo_size};
                }

                h_showdowns.push_back(calc);
                sd_count++;
            }
        }
        h_sd_levels.push_back({sd_start, sd_count});
    }

    if (use_turn_chunking_) {
        size_t cursor = 0;
        h_flop_sd_levels_.reserve(h_flop_levels_.size());
        for (size_t i = 0; i < h_flop_levels_.size() && cursor < h_sd_levels.size(); ++i, ++cursor) {
            h_flop_sd_levels_.push_back(h_sd_levels[cursor]);
        }
        for (auto& chunk : turn_chunks_) {
            chunk.sd_levels.reserve(chunk.levels.size());
            for (size_t i = 0; i < chunk.levels.size() && cursor < h_sd_levels.size(); ++i, ++cursor) {
                chunk.sd_levels.push_back(h_sd_levels[cursor]);
            }
        }
    }
}

// M3: copy-on-read telemetry snapshot accessor.
GpuTelemetrySnapshot HipPCfrSolver::getGpuTelemetrySnapshot() const {
    std::lock_guard<std::mutex> lock(telemetry_mutex);
    return telemetry_snapshot;
}

// M3: rebuild the read-only telemetry snapshot from current solver state.
void HipPCfrSolver::refreshGpuTelemetrySnapshot(bool query_vram) {
    GpuTelemetrySnapshot snap;
    snap.multi_gpu_requested = telemetry_multi_gpu_requested;
    snap.visible_device_count = telemetry_visible_device_count;
    snap.active_device_count = active_device_count;
    snap.multi_gpu_active = (active_device_count > 1);
    snap.fallback_active = telemetry_multi_gpu_requested && active_device_count <= 1;
    snap.fallback_reason = telemetry_fallback_reason;
    snap.available = !device_buffers.empty() && telemetry_visible_device_count > 0;

    for (int d = 0; d < (int)device_buffers.size(); ++d) {
        const DeviceBuffers& dev = device_buffers[d];
        GpuDeviceTelemetry t;
        t.device_id = dev.device_id;
        char name[256] = {0};
        char arch[128] = {0};
        size_t vram_total = 0;
        if (hip_get_device_info(dev.device_id, name, sizeof(name), arch, sizeof(arch), &vram_total)) {
            t.name = name;
            t.arch = arch;
            t.vram_total_gb = (double)vram_total / (1024.0 * 1024.0 * 1024.0);
        }
        if (query_vram && hip_initialize_device(dev.device_id)) {
            size_t free_byte = 0, total_byte = 0;
            if (hipMemGetInfo(&free_byte, &total_byte) == hipSuccess) {
                t.vram_free_gb = (double)free_byte / (1024.0 * 1024.0 * 1024.0);
                t.vram_used_gb = (double)(total_byte - free_byte) / (1024.0 * 1024.0 * 1024.0);
            }
        }
        t.level_begin = dev.level_begin;
        t.level_end = dev.level_end;
        t.graph_forward_created = dev.graph_forward_created;
        t.graph_backward_created = dev.graph_backward_created;
        t.graph_created = dev.graph_created;
        snap.devices.push_back(t);
    }

    std::lock_guard<std::mutex> lock(telemetry_mutex);
    telemetry_snapshot = snap;
}

// M2a: contiguous BFS level-range partition across same-arch HIP devices.
void HipPCfrSolver::selectActiveDevices() {
    active_device_count = 1;
    device_buffers.clear();
    telemetry_fallback_reason.clear();
    telemetry_multi_gpu_requested = false;

    int visible = hip_get_device_count();
    if (visible < 1) visible = 1;
    telemetry_visible_device_count = visible;

    // M3b: resolve requested device count from explicit mode first, then env.
    int requested = 1;
    const char* mode_name = "env";
    bool explicit_multi = false;
    switch (gpu_launch_options_.mode) {
        case GpuLaunchMode::Single:
            requested = 1;
            mode_name = "single";
            break;
        case GpuLaunchMode::MultiAll:
            requested = visible;
            mode_name = "all";
            explicit_multi = true;
            break;
        case GpuLaunchMode::MultiCount:
            requested = std::max(1, gpu_launch_options_.device_count);
            mode_name = "count";
            explicit_multi = (requested > 1);
            break;
        case GpuLaunchMode::Environment:
        default: {
            // Parse GPUPOKER_MULTI_GPU. Default (unset) => single device.
            const char* env = std::getenv("GPUPOKER_MULTI_GPU");
            if (env && env[0] != '\0') {
                std::string val(env);
                std::string lower = val;
                std::transform(lower.begin(), lower.end(), lower.begin(), ::tolower);
                if (lower == "1" || lower == "true" || lower == "all") {
                    requested = visible;
                } else {
                    char* end = nullptr;
                    long parsed = std::strtol(val.c_str(), &end, 10);
                    if (end && *end == '\0' && parsed > 1) requested = (int)parsed;
                }
            }
            mode_name = "env";
            break;
        }
    }

    telemetry_multi_gpu_requested = explicit_multi || (requested > 1);

    if (explicit_multi && visible < 2) {
        telemetry_fallback_reason = "only 1 HIP device visible";
    }

    if (requested <= 1 || visible < 2) {
        active_device_count = 1;
        // Normal single-GPU mode (unset/0/1 device) is NOT a fallback.
        qDebug().noquote() << "M3: multi-GPU selection mode=" << mode_name
                           << "requested=" << requested
                           << (telemetry_multi_gpu_requested ? "multi" : "single")
                           << "visible=" << visible << "active=" << active_device_count
                           << "ids=[0]"
                           << (telemetry_fallback_reason.empty() ? QString() : ("fallback=" + QString::fromStdString(telemetry_fallback_reason)));
        refreshGpuTelemetrySnapshot(false);
        return;
    }

    // Require same gcnArchName as device 0.
    char arch0[128] = {0};
    size_t vram0 = 0;
    if (!hip_get_device_info(0, nullptr, 0, arch0, sizeof(arch0), &vram0)) {
        qWarning() << "M2a: failed to query device 0 arch; falling back to single device.";
        telemetry_fallback_reason = "failed to query device 0 arch";
        active_device_count = 1;
        refreshGpuTelemetrySnapshot(false);
        return;
    }

    std::vector<int> compatible;
    compatible.push_back(0);
    for (int i = 1; i < visible && (int)compatible.size() < requested; ++i) {
        char name[256] = {0};
        char arch[128] = {0};
        size_t vram = 0;
        if (!hip_get_device_info(i, name, sizeof(name), arch, sizeof(arch), &vram)) {
            qWarning() << "M2a: failed to query device" << i << "; skipping.";
            continue;
        }
        if (std::strcmp(arch, arch0) != 0) {
            qWarning() << "M2a: device" << i << "arch" << arch << "!= device 0 arch" << arch0 << "; skipping.";
            continue;
        }
        compatible.push_back(i);
    }

    if ((int)compatible.size() < 2) {
        qWarning() << "M2a: fewer than 2 same-arch compatible GPUs; falling back to single device.";
        telemetry_fallback_reason = "fewer than 2 same-arch compatible GPUs";
        active_device_count = 1;
        refreshGpuTelemetrySnapshot(false);
        return;
    }

    int count = std::min((int)compatible.size(), (int)num_levels);
    if (count < 2) {
        qWarning() << "M2a: not enough BFS levels to partition across GPUs; falling back to single device.";
        telemetry_fallback_reason = "not enough BFS levels to partition across GPUs";
        active_device_count = 1;
        refreshGpuTelemetrySnapshot(false);
        return;
    }

    active_device_count = count;
    compatible.resize(count);

    device_buffers.resize(active_device_count);
    for (int d = 0; d < active_device_count; ++d) {
        device_buffers[d].device_id = compatible[d];
    }

    QString ids;
    for (int d = 0; d < active_device_count; ++d) {
        if (d) ids += ", ";
        ids += QString::number(device_buffers[d].device_id);
    }
    qDebug().noquote() << "M2a: multi-GPU enabled; selected" << active_device_count
                       << "device(s) [" << ids << "] arch=" << arch0;

    // M3: selection/fallback summary.
    qDebug().noquote() << "M3: multi-GPU selection mode=" << mode_name
                       << "requested=" << requested
                       << (telemetry_multi_gpu_requested ? "multi" : "single")
                       << "visible=" << visible << "active=" << active_device_count
                       << "ids=[" << ids << "]"
                       << (telemetry_fallback_reason.empty() ? QString() : ("fallback=" + QString::fromStdString(telemetry_fallback_reason)));
    refreshGpuTelemetrySnapshot(false);
}

namespace {
// Exact bytes of one contiguous level slice [lb, le) owned by device `d`.
// Mirrors printExpectedVramUsage() / allocateDeviceMemory() accounting.
static size_t exactSliceBytes(
    const std::vector<uint64_t>& states,
    const std::vector<uint64_t>& trainable,
    const std::vector<uint64_t>& leaves,
    const std::vector<uint64_t>& showdowns,
    int lb, int le, int d, int num_levels,
    size_t total_node_data_size,
    const GpuPrecisionConfig& precision,
    size_t showdown_comb_count)
{
    bool is_last = (le >= num_levels);
    int halo_level = is_last ? -1 : le;

    uint64_t owned_states = 0;
    uint64_t local_max_level_size = 0;
    uint64_t local_trainable = 0;
    uint64_t local_leaves = 0;
    uint64_t local_showdowns = 0;
    for (int lv = lb; lv < le; ++lv) {
        owned_states += states[lv];
        if (states[lv] > local_max_level_size) local_max_level_size = states[lv];
        local_trainable += trainable[lv];
        local_leaves += leaves[lv];
        local_showdowns += showdowns[lv];
    }
    uint64_t halo_states = 0;
    if (halo_level >= 0 && halo_level < num_levels) {
        halo_states = states[halo_level];
        if (halo_states > local_max_level_size) local_max_level_size = halo_states;
    }
    uint64_t local_state_count = owned_states + halo_states;

    size_t local_train_bytes = gpuBufferBytes(precision.trainable_regrets, (size_t)std::max((uint64_t)1, local_trainable));
    size_t local_cum_bytes = gpuBufferBytes(precision.trainable_cum, (size_t)std::max((uint64_t)1, local_trainable));
    size_t local_locked_bytes = (size_t)((local_trainable + 7) / 8);
    if (local_locked_bytes == 0) local_locked_bytes = 1;
    size_t reach_bytes = gpuBufferBytes(precision.reach, (size_t)std::max((uint64_t)1, local_max_level_size) * total_node_data_size);
    size_t util_bytes = gpuBufferBytes(precision.utilities, (size_t)std::max((uint64_t)1, local_max_level_size) * total_node_data_size);
    size_t leaf_bytes = gpuBufferBytes(precision.leaf_utilities, (size_t)std::max((uint64_t)1, local_leaves) * total_node_data_size);

    return (size_t)std::max((uint64_t)1, local_state_count) * sizeof(GpuState)
        + local_train_bytes + local_cum_bytes + local_locked_bytes
        + 2 * std::max(reach_bytes, util_bytes) + leaf_bytes
        + (d == 0 ? gpuBufferBytes(precision.reach, total_node_data_size) : 0)
        + (size_t)local_showdowns * sizeof(ShowdownPrecalc)
        + showdown_comb_count * sizeof(GpuShowdownComb)
        + total_node_data_size * sizeof(GpuRangeCard)
        + total_node_data_size * sizeof(int)
        + 2 * (size_t)num_levels * sizeof(int)
        + 2 * sizeof(float);
}
} // namespace

void HipPCfrSolver::computeFreeVramAwareLevelPartition(
    const LevelPartitionInput& in,
    std::vector<int>& out_level_begin,
    std::vector<int>& out_level_end,
    std::vector<size_t>* out_slice_bytes)
{
    const int num_levels = (int)in.states.size();
    const int N = std::max(1, in.active_device_count);
    out_level_begin.assign(N, 0);
    out_level_end.assign(N, 0);
    if (out_slice_bytes) out_slice_bytes->assign(N, 0);
    if (num_levels <= 0) return;

    if (N == 1 || num_levels < N) {
        out_level_begin[0] = 0;
        out_level_end[0] = num_levels;
        for (int d = 1; d < N; ++d) { out_level_begin[d] = num_levels; out_level_end[d] = num_levels; }
        if (out_slice_bytes) {
            (*out_slice_bytes)[0] = exactSliceBytes(in.states, in.trainable, in.leaves, in.showdowns,
                0, num_levels, 0, num_levels, in.total_node_data_size, in.precision, in.showdown_comb_count);
        }
        return;
    }

    std::vector<long double> cap(N, 1.0L);
    bool have_caps = (in.device_free_bytes.size() == (size_t)N);
    if (have_caps) {
        for (int d = 0; d < N; ++d) {
            if (in.device_free_bytes[d] == 0) { have_caps = false; break; }
        }
    }
    if (have_caps) {
        for (int d = 0; d < N; ++d) cap[d] = (long double)in.device_free_bytes[d] * 0.95L;
    }

    if (N == 2) {
        long double best_score = -1.0L;
        size_t best_combined = 0;
        int best_k = 1;
        for (int k = 1; k < num_levels; ++k) {
            size_t b0 = exactSliceBytes(in.states, in.trainable, in.leaves, in.showdowns,
                0, k, 0, num_levels, in.total_node_data_size, in.precision, in.showdown_comb_count);
            size_t b1 = exactSliceBytes(in.states, in.trainable, in.leaves, in.showdowns,
                k, num_levels, 1, num_levels, in.total_node_data_size, in.precision, in.showdown_comb_count);
            long double score = std::max((long double)b0 / cap[0], (long double)b1 / cap[1]);
            size_t combined = b0 + b1;
            bool better = (best_score < 0.0L)
                || (score < best_score - 1e-12L)
                || (std::fabs(score - best_score) <= 1e-12L && combined < best_combined);
            if (better) { best_score = score; best_combined = combined; best_k = k; }
        }
        out_level_begin[0] = 0; out_level_end[0] = best_k;
        out_level_begin[1] = best_k; out_level_end[1] = num_levels;
        if (out_slice_bytes) {
            (*out_slice_bytes)[0] = exactSliceBytes(in.states, in.trainable, in.leaves, in.showdowns,
                0, best_k, 0, num_levels, in.total_node_data_size, in.precision, in.showdown_comb_count);
            (*out_slice_bytes)[1] = exactSliceBytes(in.states, in.trainable, in.leaves, in.showdowns,
                best_k, num_levels, 1, num_levels, in.total_node_data_size, in.precision, in.showdown_comb_count);
        }
        return;
    }

    std::vector<long double> level_weight(num_levels, 0.0L);
    long double total_weight = 0.0L;
    for (int L = 0; L < num_levels; ++L) {
        long double w = (long double)in.states[L] * (long double)sizeof(GpuState)
            + (long double)in.trainable[L] * (long double)(gpuBytesPerElement(in.precision.trainable_regrets)
                + gpuBytesPerElement(in.precision.trainable_cum))
            + (long double)in.leaves[L] * (long double)in.total_node_data_size
                * (long double)gpuBytesPerElement(in.precision.leaf_utilities);
        level_weight[L] = w;
        total_weight += w;
    }

    long double cap_sum = 0.0L;
    for (int d = 0; d < N; ++d) cap_sum += cap[d];
    if (cap_sum <= 0.0L) cap_sum = (long double)N;

    int L = 0;
    long double consumed_weight = 0.0L;
    long double consumed_share = 0.0L;
    for (int d = 0; d < N; ++d) {
        out_level_begin[d] = L;
        int remaining_levels = num_levels - L;
        int remaining_devices = N - d;
        int max_take = remaining_levels - (remaining_devices - 1);
        if (max_take <= 0) { out_level_end[d] = L; continue; }

        long double share_d = (d == N - 1) ? (1.0L - consumed_share) : (cap[d] / cap_sum);
        long double target_weight = (total_weight > 0.0L) ? (consumed_weight + share_d * total_weight) : 0.0L;

        int take = 0;
        long double acc = consumed_weight;
        while (take < max_take) {
            if (take > 0 && total_weight > 0.0L) {
                long double next = acc + level_weight[L];
                if (std::fabs(next - target_weight) > std::fabs(acc - target_weight)) break;
            }
            acc += level_weight[L];
            ++L;
            ++take;
        }
        if (take == 0) { acc += level_weight[L]; ++L; take = 1; }
        consumed_weight = acc;
        consumed_share += share_d;
        out_level_end[d] = L;
    }
    out_level_end[N - 1] = num_levels;

    if (out_slice_bytes) {
        for (int d = 0; d < N; ++d) {
            (*out_slice_bytes)[d] = exactSliceBytes(in.states, in.trainable, in.leaves, in.showdowns,
                out_level_begin[d], out_level_end[d], d, num_levels,
                in.total_node_data_size, in.precision, in.showdown_comb_count);
        }
    }
}

void HipPCfrSolver::computeLevelPartition() {
    int N = active_device_count;
    if (N <= 0) return;

    const int total_node_data_size = (int)(ranges[0].size() + ranges[1].size());

    LevelPartitionInput in;
    in.states.assign(num_levels, 0);
    in.trainable.assign(num_levels, 0);
    in.leaves.assign(num_levels, 0);
    in.showdowns.assign(num_levels, 0);
    for (int L = 0; L < num_levels; ++L) {
        int level_start = h_levels[L].first;
        int level_size = h_levels[L].second;
        in.states[L] = (uint64_t)level_size;
        uint64_t trainable = 0;
        uint64_t leaves = 0;
        for (int i = level_start; i < level_start + level_size; ++i) {
            int nt = unpack_node_type(h_states[i].packed);
            if (nt == (int)GameTreeNode::ACTION) {
                trainable += (uint64_t)unpack_action_count(h_states[i].packed) * (uint64_t)h_states[i].range_size;
            } else if (nt == (int)GameTreeNode::SHOWDOWN || nt == (int)GameTreeNode::TERMINAL) {
                leaves += 1;
            }
        }
        in.trainable[L] = trainable;
        in.leaves[L] = leaves;
        if (L < (int)h_sd_levels.size()) in.showdowns[L] = (uint64_t)h_sd_levels[L].second;
    }
    in.total_node_data_size = (size_t)total_node_data_size;
    in.precision = precision_;
    in.showdown_comb_count = h_showdown_combs.size();
    in.active_device_count = N;

    std::vector<size_t> free_bytes(N, 0);
    bool all_ok = true;
    for (int d = 0; d < N; ++d) {
        size_t fb = 0, tb = 0;
        int dev_id = (d < (int)device_buffers.size()) ? device_buffers[d].device_id : d;
        if (hip_get_device_mem_info(dev_id, &fb, &tb) && fb > 0) free_bytes[d] = fb;
        else all_ok = false;
    }
    if (all_ok) in.device_free_bytes = free_bytes;

    std::vector<int> level_begin, level_end;
    std::vector<size_t> slice_bytes;
    computeFreeVramAwareLevelPartition(in, level_begin, level_end, &slice_bytes);

    for (int d = 0; d < N; ++d) {
        device_buffers[d].level_begin = level_begin[d];
        device_buffers[d].level_end = level_end[d];
    }
    device_buffers[N - 1].level_end = num_levels;

    {
        QString split;
        for (int d = 0; d < N; ++d) {
            if (d) split += QStringLiteral("; ");
            double gb = (double)(d < (int)slice_bytes.size() ? slice_bytes[d] : 0) / (1024.0 * 1024.0 * 1024.0);
            QString free_str = all_ok
                ? QString::number((double)free_bytes[d] / (1024.0 * 1024.0 * 1024.0), 'f', 2) + QStringLiteral("GB free")
                : QStringLiteral("no-vram");
            split += QStringLiteral("dev%1[%2,%3) ~%4GB (%5)")
                         .arg(d)
                         .arg(device_buffers[d].level_begin)
                         .arg(device_buffers[d].level_end)
                         .arg(QString::number(gb, 'f', 2), free_str);
        }
        qDebug().noquote() << "M2a: free-VRAM-aware level split:" << split;
    }

    // Derive per-device rebasing bases and local slab sizes.
    for (int d = 0; d < N; ++d) {
        DeviceBuffers& dev = device_buffers[d];
        dev.state_base = h_levels[dev.level_begin].first;
        int owned_states = 0;
        for (int L = dev.level_begin; L < dev.level_end; ++L) owned_states += h_levels[L].second;
        dev.owned_state_end = dev.state_base + owned_states;
        dev.is_last_device = (dev.level_end >= num_levels);
        dev.has_halo = !dev.is_last_device;
        dev.next_level_count = dev.has_halo ? h_levels[dev.level_end].second : 0;
        dev.local_state_count = owned_states + dev.next_level_count;

        dev.local_max_level_size = 0;
        for (int L = dev.level_begin; L < dev.level_end; ++L) {
            if (h_levels[L].second > dev.local_max_level_size) dev.local_max_level_size = h_levels[L].second;
        }
        if (dev.has_halo && h_levels[dev.level_end].second > dev.local_max_level_size) {
            dev.local_max_level_size = h_levels[dev.level_end].second;
        }

        int trainable_base = -1;
        int local_trainable = 0;
        for (int L = dev.level_begin; L < dev.level_end; ++L) {
            int level_start = h_levels[L].first;
            int level_size = h_levels[L].second;
            for (int i = level_start; i < level_start + level_size; ++i) {
                if (unpack_node_type(h_states[i].packed) == (int)GameTreeNode::ACTION) {
                    int off = h_states[i].trainable_offset;
                    if (off >= 0 && (trainable_base < 0 || off < trainable_base)) trainable_base = off;
                    local_trainable += unpack_action_count(h_states[i].packed) * h_states[i].range_size;
                }
            }
        }
        dev.trainable_base = (trainable_base < 0) ? 0 : trainable_base;
        dev.local_trainable_size = local_trainable;

        int leaf_min = -1, leaf_max = -1;
        for (int i = dev.state_base; i < dev.state_base + dev.local_state_count; ++i) {
            int nt = unpack_node_type(h_states[i].packed);
            if (nt == (int)GameTreeNode::SHOWDOWN || nt == (int)GameTreeNode::TERMINAL) {
                int leaf = h_states[i].child_start_idx;
                if (leaf_min < 0 || leaf < leaf_min) leaf_min = leaf;
                if (leaf > leaf_max) leaf_max = leaf;
            }
        }
        dev.leaf_base = (leaf_min < 0) ? 0 : leaf_min;
        dev.local_leaf_count = (leaf_min < 0) ? 0 : (leaf_max - leaf_min + 1);

        int sd_base = -1, sd_count = 0;
        for (int L = dev.level_begin; L < dev.level_end; ++L) {
            int lvl_sd_start = h_sd_levels[L].first;
            int lvl_sd_count = h_sd_levels[L].second;
            if (lvl_sd_count > 0) {
                if (sd_base < 0) sd_base = lvl_sd_start;
                sd_count += lvl_sd_count;
            }
        }
        dev.sd_base = (sd_base < 0) ? 0 : sd_base;
        dev.sd_count = sd_count;
    }
}

void HipPCfrSolver::allocateDeviceMemory() {
    device_buffers.clear();
    selectActiveDevices();
    if (device_buffers.empty()) {
        device_buffers.resize(active_device_count);
        device_buffers[0].device_id = 0;
    }

    if (!hip_initialize_device(device_buffers[0].device_id)) {
        throw std::runtime_error("Failed to initialize AMD GPU device via HIP.");
    }

    // M0: report detected HIP devices (detection only, single-GPU path unchanged).
    logDetectedGpuDevices();

    if (active_device_count == 1) {
        DeviceBuffers& dev = device_buffers[0];
        dev.level_begin = 0;
        dev.level_end = num_levels;
        dev.state_base = 0;
        dev.local_state_count = (int)h_states.size();
        dev.owned_state_end = (int)h_states.size();
        dev.has_halo = false;
        dev.is_last_device = true;
        dev.next_level_count = 0;
        dev.trainable_base = 0;
        dev.local_trainable_size = total_trainable_size;
        dev.leaf_base = 0;
        dev.local_leaf_count = total_leaf_nodes;
        dev.sd_base = 0;
        dev.sd_count = (int)h_showdowns.size();
    }
    computeLevelPartition();

    int least_priority, greatest_priority;
    hipDeviceGetStreamPriorityRange(&least_priority, &greatest_priority);

    for (int d = 0; d < active_device_count; ++d) {
        DeviceBuffers& dev = device_buffers[d];
        if (!hip_initialize_device(dev.device_id)) {
            throw std::runtime_error("Failed to initialize AMD GPU device via HIP.");
        }
        hipStreamCreateWithPriority(&dev.stream, hipStreamDefault, least_priority);
        if (active_device_count > 1) dev.graph_created = false;
    }

    // Run the detailed prediction dashboard before allocations hit the driver
    printExpectedVramUsage();
    reportGpuMemory("Pre-Allocation Baseline");

    int total_node_data_size = ranges[0].size() + ranges[1].size();

    // Precompute range card + mapping tables shared across devices.
    std::vector<GpuRangeCard> h_range_cards_0(ranges[0].size());
    for (size_t i = 0; i < ranges[0].size(); ++i) {
        h_range_cards_0[i].card1 = ranges[0][i].card1;
        h_range_cards_0[i].card2 = ranges[0][i].card2;
    }
    std::vector<GpuRangeCard> h_range_cards_1(ranges[1].size());
    for (size_t i = 0; i < ranges[1].size(); ++i) {
        h_range_cards_1[i].card1 = ranges[1][i].card1;
        h_range_cards_1[i].card2 = ranges[1][i].card2;
    }
    std::vector<int> h_p0_to_p1(ranges[0].size(), -1);
    std::vector<int> h_p1_to_p0(ranges[1].size(), -1);
    for (size_t i = 0; i < ranges[0].size(); ++i) {
        h_p0_to_p1[i] = pcm.indPlayer2Player(0, 1, i);
    }
    for (size_t i = 0; i < ranges[1].size(); ++i) {
        h_p1_to_p0[i] = pcm.indPlayer2Player(1, 0, i);
    }
    std::vector<int> h_level_starts;
    std::vector<int> h_level_counts;
    for (const auto& pair : h_levels) {
        h_level_starts.push_back(pair.first);
        h_level_counts.push_back(pair.second);
    }

    for (int d = 0; d < active_device_count; ++d) {
        DeviceBuffers& dev = device_buffers[d];
        int device_id = dev.device_id;

        // --- Local rebased GpuState slab ---
        int slab_count = std::max(1, dev.local_state_count);
        std::vector<GpuState> local_states(slab_count);
        for (int i = 0; i < dev.local_state_count; ++i) {
            GpuState s = h_states[dev.state_base + i];
            int nt = unpack_node_type(s.packed);
            bool is_leaf = (nt == (int)GameTreeNode::SHOWDOWN || nt == (int)GameTreeNode::TERMINAL);
            if (is_leaf) {
                s.child_start_idx -= dev.leaf_base;
            } else {
                if (s.child_start_idx >= dev.state_base) {
                    s.child_start_idx -= dev.state_base;
                } else {
                    s.child_start_idx = -1;
                }
            }
            bool in_owned = (dev.state_base + i) < dev.owned_state_end;
            if (nt == (int)GameTreeNode::ACTION && in_owned && s.trainable_offset >= 0) {
                s.trainable_offset -= dev.trainable_base;
            } else if (nt == (int)GameTreeNode::ACTION) {
                s.trainable_offset = -1; // halo action state
            }
            local_states[i] = s;
        }
        dev.d_states = (GpuState*)hip_allocate_device((size_t)slab_count * sizeof(GpuState), device_id);
        if (dev.d_states) {
            hip_copy_to_device(dev.d_states, local_states.data(), (size_t)slab_count * sizeof(GpuState), device_id);
        }

        // --- Trainable slices (regrets / cum / locked) ---
        size_t local_train_bytes = gpuBufferBytes(precision_.trainable_regrets, (size_t)std::max(1, dev.local_trainable_size));
        size_t local_cum_bytes = gpuBufferBytes(precision_.trainable_cum, (size_t)std::max(1, dev.local_trainable_size));
        dev.d_regrets = hip_allocate_device(local_train_bytes, device_id);
        dev.d_cum_strategies = hip_allocate_device(local_cum_bytes, device_id);
        size_t local_locked_bytes = (size_t)std::max(1, (dev.local_trainable_size + 7) / 8);
        dev.d_locked = (uint8_t*)hip_allocate_device(local_locked_bytes, device_id);
        if (dev.d_regrets) hip_memset_device(dev.d_regrets, 0, local_train_bytes, device_id);
        if (dev.d_cum_strategies) hip_memset_device(dev.d_cum_strategies, 0, local_cum_bytes, device_id);
        if (dev.d_locked) hip_memset_device(dev.d_locked, 0, local_locked_bytes, device_id);

        if (dev.local_trainable_size > 0 && dev.trainable_base + dev.local_trainable_size <= total_trainable_size) {
            int n = dev.local_trainable_size;
            // Regrets/cum strategies were already zeroed by hip_memset_device above;
            // all supported GPU formats encode 0.0f as all-zero bytes.
            // Build d_locked bit-by-bit from global h_locked (may be unaligned).
            std::vector<uint8_t> tmp_locked(local_locked_bytes, 0);
            for (int i = 0; i < n; ++i) {
                int g = dev.trainable_base + i;
                if ((h_locked[g >> 3] >> (g & 7)) & 1) tmp_locked[i >> 3] |= (1 << (i & 7));
            }
            if (dev.d_locked) hip_copy_to_device(dev.d_locked, tmp_locked.data(), local_locked_bytes, device_id);
        }

        // --- Reach / utility / leaf buffers ---
        size_t local_level_rows = (size_t)std::max(1, dev.local_max_level_size);
        size_t reach_bytes = gpuBufferBytes(precision_.reach, local_level_rows * (size_t)total_node_data_size);
        size_t util_bytes = gpuBufferBytes(precision_.utilities, local_level_rows * (size_t)total_node_data_size);
        size_t leaf_bytes = gpuBufferBytes(precision_.leaf_utilities, (size_t)std::max(1, dev.local_leaf_count) * (size_t)total_node_data_size);

        // Part 1: alias reach and utility ping-pong buffers onto two shared
        // allocations sized max(reach_bytes, util_bytes). Forward pass uses
        // reach only; backward pass uses utilities only (and passes nullptr
        // for reach), so the two families never overlap in time.
        size_t scratch_bytes = std::max(reach_bytes, util_bytes);
        dev.d_scratch_a = hip_allocate_device(scratch_bytes, device_id);
        dev.d_scratch_b = hip_allocate_device(scratch_bytes, device_id);
        dev.d_reach_probs_in = dev.d_scratch_a;
        dev.d_reach_probs_out = dev.d_scratch_b;
        dev.d_utilities_in = dev.d_scratch_a;
        dev.d_utilities_out = dev.d_scratch_b;
        dev.d_leaf_utilities = hip_allocate_device(leaf_bytes, device_id);
        if (dev.d_scratch_a) hip_memset_device(dev.d_scratch_a, 0, scratch_bytes, device_id);
        if (dev.d_scratch_b) hip_memset_device(dev.d_scratch_b, 0, scratch_bytes, device_id);
        if (dev.d_leaf_utilities) hip_memset_device(dev.d_leaf_utilities, 0, leaf_bytes, device_id);

        if (d == 0 && use_turn_chunking_) {
            size_t flop_leaf_bytes = gpuBufferBytes(
                precision_.leaf_utilities,
                (size_t)std::max(1, flop_leaf_count_) * (size_t)total_node_data_size);
            size_t tc_reach_bytes = gpuBufferBytes(
                precision_.reach,
                (size_t)std::max(1, num_turn_chances_) * (size_t)total_node_data_size);
            size_t tc_util_bytes =
                (size_t)std::max(1, num_turn_chances_) * (size_t)total_node_data_size * sizeof(float);
            dev.d_flop_leaf_utilities = hip_allocate_device(flop_leaf_bytes, device_id);
            dev.d_turn_chance_reach = hip_allocate_device(tc_reach_bytes, device_id);
            dev.d_turn_chance_util = (float*)hip_allocate_device(tc_util_bytes, device_id);
            if (dev.d_flop_leaf_utilities) hip_memset_device(dev.d_flop_leaf_utilities, 0, flop_leaf_bytes, device_id);
            if (dev.d_turn_chance_reach) hip_memset_device(dev.d_turn_chance_reach, 0, tc_reach_bytes, device_id);
            if (dev.d_turn_chance_util) hip_memset_device(dev.d_turn_chance_util, 0, tc_util_bytes, device_id);
            if (!h_chunk_spans_.empty()) {
                size_t spans_bytes = h_chunk_spans_.size() * sizeof(TurnChunkSpan);
                dev.d_chunk_spans = (TurnChunkSpan*)hip_allocate_device(spans_bytes, device_id);
                if (dev.d_chunk_spans) {
                    hip_copy_to_device(dev.d_chunk_spans, h_chunk_spans_.data(), spans_bytes, device_id);
                }
            }
        }

        if (d == 0) {
            size_t root_bytes = gpuBufferBytes(precision_.reach, (size_t)total_node_data_size);
            dev.d_root_reach_probs = hip_allocate_device(root_bytes, device_id);
            if (dev.d_root_reach_probs) hip_memset_device(dev.d_root_reach_probs, 0, root_bytes, device_id);
        } else {
            dev.d_root_reach_probs = nullptr;
        }

        // --- Showdowns slice ---
        if (dev.sd_count > 0 && !h_showdowns.empty()) {
            std::vector<ShowdownPrecalc> slice(dev.sd_count);
            for (int i = 0; i < dev.sd_count; ++i) {
                ShowdownPrecalc c = h_showdowns[dev.sd_base + i];
                c.state_idx -= dev.state_base;
                slice[i] = c;
            }
            dev.d_showdowns = (ShowdownPrecalc*)hip_allocate_device((size_t)dev.sd_count * sizeof(ShowdownPrecalc), device_id);
            if (dev.d_showdowns) hip_copy_to_device(dev.d_showdowns, slice.data(), (size_t)dev.sd_count * sizeof(ShowdownPrecalc), device_id);
        } else {
            dev.d_showdowns = nullptr;
        }

        if (!h_showdown_combs.empty()) {
            dev.d_showdown_combs = (GpuShowdownComb*)hip_allocate_device(h_showdown_combs.size() * sizeof(GpuShowdownComb), device_id);
            if (dev.d_showdown_combs) hip_copy_to_device(dev.d_showdown_combs, h_showdown_combs.data(), h_showdown_combs.size() * sizeof(GpuShowdownComb), device_id);
        }

        // --- Range cards + maps (duplicated full per device) ---
        if (!h_range_cards_0.empty()) {
            dev.d_range_cards_0 = (GpuRangeCard*)hip_allocate_device(h_range_cards_0.size() * sizeof(GpuRangeCard), device_id);
            if (dev.d_range_cards_0) hip_copy_to_device(dev.d_range_cards_0, h_range_cards_0.data(), h_range_cards_0.size() * sizeof(GpuRangeCard), device_id);
        }
        if (!h_range_cards_1.empty()) {
            dev.d_range_cards_1 = (GpuRangeCard*)hip_allocate_device(h_range_cards_1.size() * sizeof(GpuRangeCard), device_id);
            if (dev.d_range_cards_1) hip_copy_to_device(dev.d_range_cards_1, h_range_cards_1.data(), h_range_cards_1.size() * sizeof(GpuRangeCard), device_id);
        }
        if (!h_p0_to_p1.empty()) {
            dev.d_p0_to_p1_map = (int*)hip_allocate_device(h_p0_to_p1.size() * sizeof(int), device_id);
            if (dev.d_p0_to_p1_map) hip_copy_to_device(dev.d_p0_to_p1_map, h_p0_to_p1.data(), h_p0_to_p1.size() * sizeof(int), device_id);
        }
        if (!h_p1_to_p0.empty()) {
            dev.d_p1_to_p0_map = (int*)hip_allocate_device(h_p1_to_p0.size() * sizeof(int), device_id);
            if (dev.d_p1_to_p0_map) hip_copy_to_device(dev.d_p1_to_p0_map, h_p1_to_p0.data(), h_p1_to_p0.size() * sizeof(int), device_id);
        }

        // --- Level boundaries + DCFR coeffs (duplicated full per device) ---
        if (!h_level_starts.empty()) {
            dev.d_level_starts = (int*)hip_allocate_device(h_level_starts.size() * sizeof(int), device_id);
            if (dev.d_level_starts) hip_copy_to_device(dev.d_level_starts, h_level_starts.data(), h_level_starts.size() * sizeof(int), device_id);
        }
        if (!h_level_counts.empty()) {
            dev.d_level_counts = (int*)hip_allocate_device(h_level_counts.size() * sizeof(int), device_id);
            if (dev.d_level_counts) hip_copy_to_device(dev.d_level_counts, h_level_counts.data(), h_level_counts.size() * sizeof(int), device_id);
        }
        dev.d_dcfr_coeffs = (float*)hip_allocate_device(2 * sizeof(float), device_id);

        // M3: per-device partition/allocation summary.
        {
            char dname[256] = {0};
            char darch[128] = {0};
            size_t dvram = 0;
            hip_get_device_info(dev.device_id, dname, sizeof(dname), darch, sizeof(darch), &dvram);
            size_t slice_bytes = (size_t)slab_count * sizeof(GpuState)
                + local_train_bytes + local_cum_bytes + local_locked_bytes
                + 2 * scratch_bytes + leaf_bytes
                + (d == 0 ? gpuBufferBytes(precision_.reach, (size_t)total_node_data_size) : 0)
                + (size_t)dev.sd_count * sizeof(ShowdownPrecalc)
                + h_showdown_combs.size() * sizeof(GpuShowdownComb)
                + (ranges[0].size() + ranges[1].size()) * sizeof(GpuRangeCard)
                + (ranges[0].size() + ranges[1].size()) * sizeof(int)
                + 2 * h_levels.size() * sizeof(int)
                + 2 * sizeof(float);
            double slice_mib = (double)slice_bytes / (1024.0 * 1024.0);
            qDebug().noquote() << "M3: device" << dev.device_id << dname << "arch=" << darch
                               << "levels" << dev.level_begin << ".." << dev.level_end - 1
                               << "slice=" << QString::number(slice_mib, 'f', 1) << "MiB ("
                               << QString::number(slice_mib / 1024.0, 'f', 2) << "GiB)"
                               << "graph_fwd=" << (dev.graph_forward_created ? "yes" : "no")
                               << "graph_bwd=" << (dev.graph_backward_created ? "yes" : "no");
        }
    }

    // M3b: per-device post-allocation baseline when multi-GPU; single line otherwise.
    if (active_device_count > 1) {
        for (auto& dev : device_buffers) {
            hip_initialize_device(dev.device_id);
            reportGpuMemory("Post-Allocation Baseline (device " + std::to_string(dev.device_id) + ")");
        }
    } else {
        reportGpuMemory("Post-Allocation Baseline");
    }
    refreshGpuTelemetrySnapshot(true);
}

void HipPCfrSolver::freeDeviceMemory() {
    // M1: single device; M2 will partition levels across devices.
    for (auto& dev : device_buffers) {
        int device_id = dev.device_id;
        if (dev.stream) {
            hipStreamDestroy(dev.stream);
            dev.stream = nullptr;
        }
        if (dev.d_states) { hip_free_device(dev.d_states, device_id); dev.d_states = nullptr; }
        if (dev.d_regrets) { hip_free_device(dev.d_regrets, device_id); dev.d_regrets = nullptr; }
        if (dev.d_cum_strategies) { hip_free_device(dev.d_cum_strategies, device_id); dev.d_cum_strategies = nullptr; }
        // Part 1: d_reach_probs_in/out and d_utilities_in/out are aliases of
        // d_scratch_a/b; free each underlying allocation exactly once.
        dev.d_reach_probs_in = nullptr;
        dev.d_reach_probs_out = nullptr;
        dev.d_utilities_in = nullptr;
        dev.d_utilities_out = nullptr;
        if (dev.d_scratch_a) { hip_free_device(dev.d_scratch_a, device_id); dev.d_scratch_a = nullptr; }
        if (dev.d_scratch_b) { hip_free_device(dev.d_scratch_b, device_id); dev.d_scratch_b = nullptr; }
        if (dev.d_root_reach_probs) { hip_free_device(dev.d_root_reach_probs, device_id); dev.d_root_reach_probs = nullptr; }
        if (dev.d_leaf_utilities) { hip_free_device(dev.d_leaf_utilities, device_id); dev.d_leaf_utilities = nullptr; }
        if (dev.d_flop_leaf_utilities) { hip_free_device(dev.d_flop_leaf_utilities, device_id); dev.d_flop_leaf_utilities = nullptr; }
        if (dev.d_turn_chance_reach) { hip_free_device(dev.d_turn_chance_reach, device_id); dev.d_turn_chance_reach = nullptr; }
        if (dev.d_turn_chance_util) { hip_free_device(dev.d_turn_chance_util, device_id); dev.d_turn_chance_util = nullptr; }
        if (dev.d_chunk_spans) { hip_free_device(dev.d_chunk_spans, device_id); dev.d_chunk_spans = nullptr; }
        if (dev.d_locked) { hip_free_device(dev.d_locked, device_id); dev.d_locked = nullptr; }

        if (dev.d_showdowns) { hip_free_device(dev.d_showdowns, device_id); dev.d_showdowns = nullptr; }
        if (dev.d_showdown_combs) { hip_free_device(dev.d_showdown_combs, device_id); dev.d_showdown_combs = nullptr; }
        if (dev.d_range_cards_0) { hip_free_device(dev.d_range_cards_0, device_id); dev.d_range_cards_0 = nullptr; }
        if (dev.d_range_cards_1) { hip_free_device(dev.d_range_cards_1, device_id); dev.d_range_cards_1 = nullptr; }
        if (dev.d_p0_to_p1_map) { hip_free_device(dev.d_p0_to_p1_map, device_id); dev.d_p0_to_p1_map = nullptr; }
        if (dev.d_p1_to_p0_map) { hip_free_device(dev.d_p1_to_p0_map, device_id); dev.d_p1_to_p0_map = nullptr; }
        if (dev.d_level_starts) { hip_free_device(dev.d_level_starts, device_id); dev.d_level_starts = nullptr; }
        if (dev.d_level_counts) { hip_free_device(dev.d_level_counts, device_id); dev.d_level_counts = nullptr; }
        if (dev.d_dcfr_coeffs) { hip_free_device(dev.d_dcfr_coeffs, device_id); dev.d_dcfr_coeffs = nullptr; }

        hip_initialize_device(device_id);
        if (dev.graph_exec) { hipGraphExecDestroy(dev.graph_exec); dev.graph_exec = nullptr; }
        if (dev.graph) { hipGraphDestroy(dev.graph); dev.graph = nullptr; }
        dev.graph_created = false;
        // M2b: destroy per-device forward/backward graphs.
        if (dev.graph_forward_exec) { hipGraphExecDestroy(dev.graph_forward_exec); dev.graph_forward_exec = nullptr; }
        if (dev.graph_forward) { hipGraphDestroy(dev.graph_forward); dev.graph_forward = nullptr; }
        dev.graph_forward_created = false;
        if (dev.graph_backward_exec) { hipGraphExecDestroy(dev.graph_backward_exec); dev.graph_backward_exec = nullptr; }
        if (dev.graph_backward) { hipGraphDestroy(dev.graph_backward); dev.graph_backward = nullptr; }
        dev.graph_backward_created = false;
        dev.d_reach_boundary = nullptr;
        dev.d_utilities_boundary = nullptr;
    }
    device_buffers.clear();
    active_device_count = 1;
    telemetry_multi_gpu_requested = false;
    telemetry_fallback_reason.clear();
    refreshGpuTelemetrySnapshot(false);
}

void HipPCfrSolver::uploadLockedNodes(const std::vector<LockedNodeUpload>& uploads) {
    if (device_buffers.empty() || uploads.empty()) return;

    for (const LockedNodeUpload& up : uploads) {
        if (up.values.empty()) continue;
        if (up.global_offset < 0 || up.global_offset >= total_trainable_size) continue;

        // Find the active device owning this global offset.
        int owner = -1;
        for (int d = 0; d < active_device_count; ++d) {
            const DeviceBuffers& dev = device_buffers[d];
            if (dev.local_trainable_size <= 0) continue;
            if (up.global_offset >= dev.trainable_base &&
                up.global_offset < dev.trainable_base + dev.local_trainable_size) {
                owner = d;
                break;
            }
        }
        if (owner < 0) continue;

        DeviceBuffers& dev = device_buffers[owner];
        if (!dev.d_cum_strategies) continue;

        size_t local_off = (size_t)(up.global_offset - dev.trainable_base);
        size_t max_elems = (size_t)dev.local_trainable_size - local_off;
        size_t count = std::min(up.values.size(), max_elems);
        if (count == 0) continue;

        std::vector<uint8_t> storage = gpuHostFloatsToStorage(up.values.data(), count, precision_.trainable_cum);
        size_t byte_off = gpuBufferBytes(precision_.trainable_cum, local_off);
        hip_initialize_device(dev.device_id);
        hip_copy_to_device((uint8_t*)dev.d_cum_strategies + byte_off, storage.data(), storage.size(), dev.device_id);
    }
}


void HipPCfrSolver::train() {
    std::vector<std::vector<PrivateCards>> player_privates(this->player_number);
    player_privates[0] = pcm.getPreflopCards(0);
    player_privates[1] = pcm.getPreflopCards(1);
    if(this->use_isomorphism){
        this->findGameSpecificIsomorphisms();
    }

    BestResponse br = BestResponse(player_privates,this->player_number,this->pcm,this->rrm,this->deck,this->debug,this->color_iso_offset,this->split_round,this->num_threads,this->use_halffloats);

    // Initial exploitability check
    syncStrategiesToCpuTree();
    this->last_exploitability = br.printExploitability(tree->getRoot(), 0, tree->getRoot()->getPot(), initial_board_long);
    this->last_iteration = 0;


    // Showdown payoffs
    float win_payoff = 1.0f;  // Standard pot win utility scaling multiplier
    float lose_payoff = -1.0f;

    qDebug().noquote() << "Starting GPU Solver in " << gpuPrecisionPresetName(precision_preset_) << " precision mode.";


    // Set initial reach probabilities at root for BOTH players
    int total_node_data_size = ranges[0].size() + ranges[1].size();
    std::vector<float> root_reach_probs(total_node_data_size);
    for (size_t i = 0; i < ranges[0].size(); ++i) {
        root_reach_probs[i] = ranges[0][i].weight;
    }
    for (size_t i = 0; i < ranges[1].size(); ++i) {
        root_reach_probs[ranges[0].size() + i] = ranges[1][i].weight;
    }
    // M1: single device; M2 partitions levels across devices.
    if (device_buffers.empty()) {
        throw std::runtime_error("HipPCfrSolver::train called with no allocated device buffers.");
    }

    if (active_device_count > 1) {
        runMultiDeviceTrain(root_reach_probs);
        return;
    }

    DeviceBuffers& dev = device_buffers[0];
    int device_id = dev.device_id;
    {
        std::vector<uint8_t> root_storage = gpuHostFloatsToStorage(root_reach_probs, precision_.reach);
        hip_copy_to_device(dev.d_reach_probs_in, root_storage.data(), root_storage.size(), device_id);
        hip_copy_to_device(dev.d_root_reach_probs, root_storage.data(), root_storage.size(), device_id);
    }

    int max_level_size = 0;
    for (const auto& pair : h_levels) {
        if (pair.second > max_level_size) max_level_size = pair.second;
    }
    size_t utilities_bytes_size = gpuBufferBytes(precision_.utilities, (size_t)max_level_size * (size_t)total_node_data_size);

    float* h_async_buffer = nullptr;
    hipHostMalloc(&h_async_buffer, total_trainable_size * sizeof(float));

    // BUILD HIP GRAPH via stream capture
    if (!dev.graph_created) {
        // Initial locks sync: zero device regrets/cum, then upload only the
        // (few) locked nodes sparsely. No whole-tree host buffers.
        hip_memset_device(dev.d_regrets, 0, gpuBufferBytes(precision_.trainable_regrets, (size_t)std::max(1, total_trainable_size)), device_id);
        hip_memset_device(dev.d_cum_strategies, 0, gpuBufferBytes(precision_.trainable_cum, (size_t)std::max(1, total_trainable_size)), device_id);
        std::fill(h_locked.begin(), h_locked.end(), 0);

        std::vector<LockedNodeUpload> lock_uploads;
        for (auto const& [key, my_idx] : action_state_map) {
            ActionNode* action_node = key.first;
            int deal = key.second;
            auto trainable = action_node->getTrainable(deal, true, this->use_halffloats);
            if (trainable && trainable->isLocked()) {
                int offset = h_states[my_idx].trainable_offset;
                int action_count = unpack_action_count(h_states[my_idx].packed);
                int range_size = h_states[my_idx].range_size;

                const auto& locked_mask = trainable->getLockedMask();
                const auto& locked_strat = trainable->getAverageStrategy();

                LockedNodeUpload up;
                up.global_offset = offset;
                up.values.assign((size_t)action_count * (size_t)range_size, 0.0f);
                for (int p = 0; p < range_size; ++p) {
                    if (locked_mask.empty() || locked_mask[p]) {
                        for (int a = 0; a < action_count; ++a) {
                            int idx = offset + a * range_size + p;
                            if (idx < 0 || idx >= total_trainable_size) continue;
                            h_locked[idx >> 3] |= (1 << (idx & 7));
                            up.values[(size_t)a * (size_t)range_size + (size_t)p] = locked_strat[a * range_size + p];
                        }
                    }
                }
                lock_uploads.push_back(std::move(up));
            }
        }

        uploadLockedNodes(lock_uploads);
        hip_copy_to_device(dev.d_locked, h_locked.data(), (total_trainable_size + 7) / 8, device_id);

        hipStreamBeginCapture(dev.stream, hipStreamCaptureModeGlobal);

        if (use_turn_chunking_) {
            size_t flop_leaf_bytes = gpuBufferBytes(
                precision_.leaf_utilities,
                (size_t)std::max(1, flop_leaf_count_) * (size_t)total_node_data_size);
            size_t tc_reach_bytes = gpuBufferBytes(
                precision_.reach,
                (size_t)std::max(1, num_turn_chances_) * (size_t)total_node_data_size);
            size_t tc_util_bytes =
                (size_t)std::max(1, num_turn_chances_) * (size_t)total_node_data_size * sizeof(float);

            // 0. Zero flop boundary buffers and restore root reach
            hipMemsetAsync(dev.d_flop_leaf_utilities, 0, flop_leaf_bytes, dev.stream);
            hipMemsetAsync(dev.d_turn_chance_reach, 0, tc_reach_bytes, dev.stream);
            hipMemsetAsync(dev.d_turn_chance_util, 0, tc_util_bytes, dev.stream);
            hipMemcpyAsync(dev.d_reach_probs_in, dev.d_root_reach_probs,
                           gpuBufferBytes(precision_.reach, root_reach_probs.size()),
                           hipMemcpyDeviceToDevice, dev.stream);

            // Phase 0: Flop-only forward pass (deal_id == 0)
            void* current_reach = dev.d_reach_probs_in;
            void* next_reach = dev.d_reach_probs_out;
            const int n_flop_levels = (int)h_flop_levels_.size();
            for (int L = 0; L < n_flop_levels; ++L) {
                int next_level_start = (L + 1 < n_flop_levels) ? h_flop_levels_[L + 1].first : (int)h_states.size();
                hip_launch_forward_pass_ex(
                    dev.d_states, (int)h_states.size(), h_flop_levels_[L].first, h_flop_levels_[L].second, next_level_start,
                    dev.d_regrets, dev.d_cum_strategies, current_reach, next_reach,
                    (int)ranges[0].size(), (int)ranges[1].size(),
                    precision_.trainable_regrets, precision_.trainable_cum, precision_.reach,
                    dev.d_range_cards_0, dev.d_range_cards_1, dev.d_locked,
                    dev.d_turn_chance_reach, dev.stream);

                if (L < (int)h_flop_sd_levels_.size() && h_flop_sd_levels_[L].second > 0) {
                    hip_launch_showdown_pass(
                        dev.d_states, h_flop_sd_levels_[L].second,
                        dev.d_showdowns + h_flop_sd_levels_[L].first, dev.d_showdown_combs,
                        current_reach, dev.d_flop_leaf_utilities,
                        (int)ranges[0].size(), (int)ranges[1].size(),
                        win_payoff, lose_payoff, h_flop_levels_[L].first,
                        precision_.reach, precision_.leaf_utilities, dev.stream);
                }

                hip_launch_terminal_pass(
                    dev.d_states, (int)h_states.size(), h_flop_levels_[L].second, h_flop_levels_[L].first,
                    current_reach, dev.d_flop_leaf_utilities,
                    (int)ranges[0].size(), (int)ranges[1].size(),
                    dev.d_range_cards_0, dev.d_range_cards_1,
                    dev.d_p0_to_p1_map, dev.d_p1_to_p0_map,
                    precision_.reach, precision_.leaf_utilities, dev.stream);

                std::swap(current_reach, next_reach);
            }

            // Phase 1: K disjoint turn chunks reusing d_scratch_a/b and d_leaf_utilities
            for (size_t k = 0; k < turn_chunks_.size(); ++k) {
                const TurnChunk& chunk = turn_chunks_[k];
                if (chunk.levels.empty() || chunk.span_count <= 0) continue;

                size_t chunk_leaf_bytes = gpuBufferBytes(
                    precision_.leaf_utilities,
                    (size_t)std::max(1, chunk.leaf_count) * (size_t)total_node_data_size);
                hipMemsetAsync(dev.d_leaf_utilities, 0, chunk_leaf_bytes, dev.stream);

                // Seed chunk Level 0 reach from d_turn_chance_reach
                hip_launch_seed_turn_chunk_reach(
                    dev.d_states, chunk.levels[0].first,
                    dev.d_chunk_spans + chunk.span_offset, chunk.span_count,
                    dev.d_turn_chance_reach, dev.d_reach_probs_in,
                    (int)ranges[0].size(), (int)ranges[1].size(),
                    dev.d_range_cards_0, dev.d_range_cards_1,
                    precision_.reach, dev.stream);

                current_reach = dev.d_reach_probs_in;
                next_reach = dev.d_reach_probs_out;
                const int n_chunk_levels = (int)chunk.levels.size();
                for (int L = 0; L < n_chunk_levels; ++L) {
                    int next_level_start = (L + 1 < n_chunk_levels) ? chunk.levels[L + 1].first : (int)h_states.size();
                    hip_launch_forward_pass(
                        dev.d_states, (int)h_states.size(), chunk.levels[L].first, chunk.levels[L].second, next_level_start,
                        dev.d_regrets, dev.d_cum_strategies, current_reach, next_reach,
                        (int)ranges[0].size(), (int)ranges[1].size(),
                        precision_.trainable_regrets, precision_.trainable_cum, precision_.reach,
                        dev.d_range_cards_0, dev.d_range_cards_1, dev.d_locked,
                        dev.stream);

                    if (L < (int)chunk.sd_levels.size() && chunk.sd_levels[L].second > 0) {
                        hip_launch_showdown_pass(
                            dev.d_states, chunk.sd_levels[L].second,
                            dev.d_showdowns + chunk.sd_levels[L].first, dev.d_showdown_combs,
                            current_reach, dev.d_leaf_utilities,
                            (int)ranges[0].size(), (int)ranges[1].size(),
                            win_payoff, lose_payoff, chunk.levels[L].first,
                            precision_.reach, precision_.leaf_utilities, dev.stream);
                    }

                    hip_launch_terminal_pass(
                        dev.d_states, (int)h_states.size(), chunk.levels[L].second, chunk.levels[L].first,
                        current_reach, dev.d_leaf_utilities,
                        (int)ranges[0].size(), (int)ranges[1].size(),
                        dev.d_range_cards_0, dev.d_range_cards_1,
                        dev.d_p0_to_p1_map, dev.d_p1_to_p0_map,
                        precision_.reach, precision_.leaf_utilities, dev.stream);

                    std::swap(current_reach, next_reach);
                }

                // Zero aliased utility ping-pong buffers before chunk backward pass
                hipMemsetAsync(dev.d_utilities_in, 0, utilities_bytes_size, dev.stream);
                hipMemsetAsync(dev.d_utilities_out, 0, utilities_bytes_size, dev.stream);

                void* current_util = dev.d_utilities_in;
                void* next_util = dev.d_utilities_out;
                for (int L = n_chunk_levels - 1; L >= 0; --L) {
                    int next_level_start = (L + 1 < n_chunk_levels) ? chunk.levels[L + 1].first : (int)h_states.size();
                    hip_launch_backward_pass(
                        dev.d_states, (int)h_states.size(), chunk.levels[L].first, chunk.levels[L].second,
                        dev.d_regrets, dev.d_cum_strategies,
                        nullptr, dev.d_leaf_utilities, current_util, next_util, next_level_start,
                        (int)ranges[0].size(), (int)ranges[1].size(),
                        dev.d_range_cards_0, dev.d_range_cards_1, dev.d_dcfr_coeffs,
                        precision_.trainable_regrets, precision_.trainable_cum, precision_.reach,
                        precision_.utilities, precision_.leaf_utilities, dev.d_locked,
                        dev.stream);

                    std::swap(current_util, next_util);
                }

                // Accumulate chunk Level 0 utilities into FP32 d_turn_chance_util
                hip_launch_accum_turn_chunk_util(
                    dev.d_states, chunk.levels[0].first,
                    dev.d_chunk_spans + chunk.span_offset, chunk.span_count,
                    dev.d_leaf_utilities, current_util, dev.d_turn_chance_util,
                    (int)ranges[0].size(), (int)ranges[1].size(),
                    dev.d_range_cards_0, dev.d_range_cards_1,
                    precision_.utilities, precision_.leaf_utilities, dev.stream);
            }

            // Phase 2: Flop-only backward pass reading summed CHANCE utilities from d_turn_chance_util
            hipMemsetAsync(dev.d_utilities_in, 0, utilities_bytes_size, dev.stream);
            hipMemsetAsync(dev.d_utilities_out, 0, utilities_bytes_size, dev.stream);
            void* current_util = dev.d_utilities_in;
            void* next_util = dev.d_utilities_out;
            for (int L = n_flop_levels - 1; L >= 0; --L) {
                int next_level_start = (L + 1 < n_flop_levels) ? h_flop_levels_[L + 1].first : (int)h_states.size();
                hip_launch_backward_pass_ex(
                    dev.d_states, (int)h_states.size(), h_flop_levels_[L].first, h_flop_levels_[L].second,
                    dev.d_regrets, dev.d_cum_strategies,
                    nullptr, dev.d_flop_leaf_utilities, current_util, next_util, next_level_start,
                    (int)ranges[0].size(), (int)ranges[1].size(),
                    dev.d_range_cards_0, dev.d_range_cards_1, dev.d_dcfr_coeffs,
                    precision_.trainable_regrets, precision_.trainable_cum, precision_.reach,
                    precision_.utilities, precision_.leaf_utilities, dev.d_locked,
                    dev.d_turn_chance_util, dev.stream);

                std::swap(current_util, next_util);
            }
        } else {
            // Unchunked single-pass execution (Turn/River or K == 1 Flop trees)
            // 0. memset leaf utilities (utilities_in/out alias reach buffers, so
            // they are zeroed after the forward pass and before the backward pass).
            hipMemsetAsync(dev.d_leaf_utilities, 0, gpuBufferBytes(precision_.leaf_utilities, (size_t)total_leaf_nodes * (size_t)total_node_data_size), dev.stream);

            // Restore root reach probabilities for Level 0
            hipMemcpyAsync(dev.d_reach_probs_in, dev.d_root_reach_probs, gpuBufferBytes(precision_.reach, root_reach_probs.size()), hipMemcpyDeviceToDevice, dev.stream);

            void* current_reach = dev.d_reach_probs_in;
            void* next_reach = dev.d_reach_probs_out;

            // 1. Forward Pass & Leaves (top-down)
            for (int L = 0; L < num_levels; ++L) {
                int next_level_start = (L + 1 < num_levels) ? h_levels[L+1].first : h_states.size();
                
                hip_launch_forward_pass(
                    dev.d_states, h_states.size(), h_levels[L].first, h_levels[L].second, next_level_start,
                    dev.d_regrets, dev.d_cum_strategies, current_reach, next_reach,
                    ranges[0].size(), ranges[1].size(),
                    precision_.trainable_regrets, precision_.trainable_cum, precision_.reach,
                    dev.d_range_cards_0, dev.d_range_cards_1, dev.d_locked,
                    dev.stream);

                int sd_start = h_sd_levels[L].first;
                int sd_count = h_sd_levels[L].second;
                if (sd_count > 0) {
                    hip_launch_showdown_pass(
                        dev.d_states, sd_count, dev.d_showdowns + sd_start, dev.d_showdown_combs,
                        current_reach, dev.d_leaf_utilities,
                        ranges[0].size(), ranges[1].size(),
                        win_payoff, lose_payoff, h_levels[L].first, precision_.reach, precision_.leaf_utilities, dev.stream);
                }

                hip_launch_terminal_pass(
                    dev.d_states, h_states.size(), h_levels[L].second, h_levels[L].first,
                    current_reach, dev.d_leaf_utilities,
                    ranges[0].size(), ranges[1].size(),
                    dev.d_range_cards_0, dev.d_range_cards_1,
                    dev.d_p0_to_p1_map, dev.d_p1_to_p0_map, precision_.reach, precision_.leaf_utilities, dev.stream);

                std::swap(current_reach, next_reach);
            }

            // Forward pass finished: reach buffers are no longer needed. Zero the
            // aliased utility ping-pong buffers before the backward pass.
            hipMemsetAsync(dev.d_utilities_in, 0, utilities_bytes_size, dev.stream);
            hipMemsetAsync(dev.d_utilities_out, 0, utilities_bytes_size, dev.stream);

            // 3. Backward Pass per level (bottom-up)
            void* current_util = dev.d_utilities_in;
            void* next_util = dev.d_utilities_out;

            for (int L = num_levels - 1; L >= 0; --L) {
                int next_level_start = (L + 1 < num_levels) ? h_levels[L+1].first : h_states.size();
                hip_launch_backward_pass(
                    dev.d_states, h_states.size(), h_levels[L].first, h_levels[L].second,
                    dev.d_regrets, dev.d_cum_strategies,
                    nullptr, dev.d_leaf_utilities, current_util, next_util, next_level_start,
                    ranges[0].size(), ranges[1].size(),
                    dev.d_range_cards_0, dev.d_range_cards_1, dev.d_dcfr_coeffs,
                    precision_.trainable_regrets, precision_.trainable_cum, precision_.reach,
                    precision_.utilities, precision_.leaf_utilities, dev.d_locked,
                    dev.stream);
                
                std::swap(current_util, next_util);
            }
        }

        hipStreamEndCapture(dev.stream, &dev.graph);
        hipGraphInstantiate(&dev.graph_exec, dev.graph, nullptr, nullptr, 0);
        dev.graph_created = true;
        refreshGpuTelemetrySnapshot(false);
    }

    auto start_time = std::chrono::high_resolution_clock::now();
    auto last_checkpoint_time = start_time;

    // Run CFR training loops
    for (int iter = 0; iter < iteration_number; ++iter) {
        if (nowstop) break;

        // 0. Update DCFR Coefficients
        float f_iter = (float)(iter + 1);
        float alpha_coef = powf(f_iter, 1.5f);
        alpha_coef = alpha_coef / (1.0f + alpha_coef);
        float strategy_coef = powf(f_iter / (f_iter + 1.0f), 2.0f);
        
        float h_dcfr[2] = {alpha_coef, strategy_coef};
        hipMemcpyAsync(dev.d_dcfr_coeffs, h_dcfr, 2 * sizeof(float), hipMemcpyHostToDevice, dev.stream);

        // 1. Launch the entire iteration via Graph
        hipGraphLaunch(dev.graph_exec, dev.stream);

        // 4. The Heartbeat (Keep the OS alive and ensure accurate timing)
        if (iter % print_interval == 0 || iter % 5 == 0) {
            hipDeviceSynchronize(); 
            std::this_thread::sleep_for(std::chrono::milliseconds(2));
        }

        if (iter > 0 && iter % print_interval == 0) {
            auto current_time = std::chrono::high_resolution_clock::now();

            std::chrono::duration<double> block_duration = current_time - last_checkpoint_time;
            std::chrono::duration<double> total_duration = current_time - start_time;
            double block_avg = block_duration.count() / print_interval;
            double total_avg = total_duration.count() / iter;
            qDebug().noquote() << "Iteration " << iter << " GTO solve in progress...\n"
                << "  -> Last " << print_interval << " iters: " 
                << block_duration.count() << "s "
                << "(" << block_avg << " s/iter)\n"
                << "  -> Total avg so far: " << total_avg << " s/iter\n" 
                << "  -> Total duration so far: " << total_duration.count() << "s";

            this->last_iteration = iter;
            last_checkpoint_time = current_time;
        }

        if (iter > 0 && iter % print_interval == 0) {
            syncStrategiesToCpuTree();
            calculateEvs();
            float exploitability = br.printExploitability(tree->getRoot(), iter, tree->getRoot()->getPot(), initial_board_long);
            this->last_exploitability = exploitability;
            this->last_iteration = iter;

            if (this->accuracy > 0.0f && exploitability <= this->accuracy) {
                qDebug().noquote() << "Target accuracy of " << this->accuracy << "% reached (current exploitability: " << exploitability << "%). Stopping solver early.";
                break;
            }
        }

    }

    qDebug().noquote() << "Solve finished";

    syncStrategiesToCpuTree();

    calculateEvs();

    // Calculate final exploitability
    float final_exploitability = br.printExploitability(tree->getRoot(), iteration_number, tree->getRoot()->getPot(), initial_board_long);
    this->last_exploitability = final_exploitability;
    this->last_iteration = iteration_number;

    freeDeviceMemory();
}

bool HipPCfrSolver::captureMultiDeviceGraphs() {
    // M2b: capture ONE forward graph + ONE backward graph per device for the
    // multi-device level-range split. Cross-device boundary exchange, stream
    // syncs, utility zeroing, root-reach restore and DCFR coeff uploads all
    // stay OUTSIDE capture (they are host-orchestrated per iteration).
    const int total_node_data_size = (int)(ranges[0].size() + ranges[1].size());

    float win_payoff = 1.0f;
    float lose_payoff = -1.0f;

    auto destroy_partial = [&]() {
        for (int d = 0; d < active_device_count; ++d) {
            DeviceBuffers& dev = device_buffers[d];
            hip_initialize_device(dev.device_id);
            if (dev.graph_forward_exec) { hipGraphExecDestroy(dev.graph_forward_exec); dev.graph_forward_exec = nullptr; }
            if (dev.graph_forward) { hipGraphDestroy(dev.graph_forward); dev.graph_forward = nullptr; }
            if (dev.graph_backward_exec) { hipGraphExecDestroy(dev.graph_backward_exec); dev.graph_backward_exec = nullptr; }
            if (dev.graph_backward) { hipGraphDestroy(dev.graph_backward); dev.graph_backward = nullptr; }
            dev.graph_forward_created = false;
            dev.graph_backward_created = false;
            dev.d_reach_boundary = nullptr;
            dev.d_utilities_boundary = nullptr;
        }
    };

    for (int d = 0; d < active_device_count; ++d) {
        DeviceBuffers& dev = device_buffers[d];
        hip_initialize_device(dev.device_id);

        // ---------- Forward graph (top-down over owned levels) ----------
        {
            void* current_reach = dev.d_reach_probs_in;
            void* next_reach = dev.d_reach_probs_out;
            hipError_t cap = hipStreamBeginCapture(dev.stream, hipStreamCaptureModeGlobal);
            if (cap != hipSuccess) {
                qWarning() << "M2b: hipStreamBeginCapture(forward) failed on device" << dev.device_id << ":" << hipGetErrorString(cap) << "- falling back to M2a manual path.";
                destroy_partial();
                return false;
            }
            for (int L = dev.level_begin; L < dev.level_end; ++L) {
                int level_start_local = h_levels[L].first - dev.state_base;
                int next_global_first = (L + 1 < num_levels) ? h_levels[L + 1].first : (dev.state_base + dev.local_state_count);
                int next_level_start_local = next_global_first - dev.state_base;
                int level_count = h_levels[L].second;

                hip_launch_forward_pass(
                    dev.d_states, dev.local_state_count, level_start_local, level_count, next_level_start_local,
                    dev.d_regrets, dev.d_cum_strategies, current_reach, next_reach,
                    (int)ranges[0].size(), (int)ranges[1].size(),
                    precision_.trainable_regrets, precision_.trainable_cum, precision_.reach,
                    dev.d_range_cards_0, dev.d_range_cards_1, dev.d_locked, dev.stream);

                int sd_start = h_sd_levels[L].first;
                int sd_count = h_sd_levels[L].second;
                if (sd_count > 0 && dev.d_showdowns) {
                    int sd_offset = sd_start - dev.sd_base;
                    if (sd_offset < 0) sd_offset = 0;
                    hip_launch_showdown_pass(
                        dev.d_states, sd_count, dev.d_showdowns + sd_offset, dev.d_showdown_combs,
                        current_reach, dev.d_leaf_utilities,
                        (int)ranges[0].size(), (int)ranges[1].size(),
                        win_payoff, lose_payoff, level_start_local, precision_.reach, precision_.leaf_utilities, dev.stream);
                }

                hip_launch_terminal_pass(
                    dev.d_states, dev.local_state_count, level_count, level_start_local,
                    current_reach, dev.d_leaf_utilities,
                    (int)ranges[0].size(), (int)ranges[1].size(),
                    dev.d_range_cards_0, dev.d_range_cards_1,
                    dev.d_p0_to_p1_map, dev.d_p1_to_p0_map, precision_.reach, precision_.leaf_utilities, dev.stream);

                std::swap(current_reach, next_reach);
            }
            hipError_t endc = hipStreamEndCapture(dev.stream, &dev.graph_forward);
            if (endc != hipSuccess) {
                qWarning() << "M2b: hipStreamEndCapture(forward) failed on device" << dev.device_id << ":" << hipGetErrorString(endc) << "- falling back to M2a manual path.";
                dev.graph_forward = nullptr;
                destroy_partial();
                return false;
            }
            hipError_t inst = hipGraphInstantiate(&dev.graph_forward_exec, dev.graph_forward, nullptr, nullptr, 0);
            if (inst != hipSuccess) {
                qWarning() << "M2b: hipGraphInstantiate(forward) failed on device" << dev.device_id << ":" << hipGetErrorString(inst) << "- falling back to M2a manual path.";
                destroy_partial();
                return false;
            }
            dev.graph_forward_created = true;
            // After L swaps this points at the buffer holding the last owned
            // level's reach rows, which the next device's forward graph needs.
            dev.d_reach_boundary = current_reach;
        }

        // ---------- Backward graph (bottom-up over owned levels) ----------
        {
            void* current_util = dev.d_utilities_in;
            void* next_util = dev.d_utilities_out;
            hipError_t cap = hipStreamBeginCapture(dev.stream, hipStreamCaptureModeGlobal);
            if (cap != hipSuccess) {
                qWarning() << "M2b: hipStreamBeginCapture(backward) failed on device" << dev.device_id << ":" << hipGetErrorString(cap) << "- falling back to M2a manual path.";
                destroy_partial();
                return false;
            }
            // Utility ping-pong buffers alias the reach buffers and are zeroed
            // once across all devices between the forward and backward passes
            // (in runMultiDeviceTrain) so cross-device boundary copies into
            // pd.d_utilities_in are never clobbered before pd runs backward.
            for (int L = dev.level_end - 1; L >= dev.level_begin; --L) {
                int level_start_local = h_levels[L].first - dev.state_base;
                int next_global_first = (L + 1 < num_levels) ? h_levels[L + 1].first : (dev.state_base + dev.local_state_count);
                int next_level_start_local = next_global_first - dev.state_base;
                int level_count = h_levels[L].second;

                hip_launch_backward_pass(
                    dev.d_states, dev.local_state_count, level_start_local, level_count,
                    dev.d_regrets, dev.d_cum_strategies,
                    nullptr, dev.d_leaf_utilities, current_util, next_util, next_level_start_local,
                    (int)ranges[0].size(), (int)ranges[1].size(),
                    dev.d_range_cards_0, dev.d_range_cards_1, dev.d_dcfr_coeffs,
                    precision_.trainable_regrets, precision_.trainable_cum, precision_.reach,
                    precision_.utilities, precision_.leaf_utilities, dev.d_locked,
                    dev.stream);

                std::swap(current_util, next_util);
            }
            hipError_t endc = hipStreamEndCapture(dev.stream, &dev.graph_backward);
            if (endc != hipSuccess) {
                qWarning() << "M2b: hipStreamEndCapture(backward) failed on device" << dev.device_id << ":" << hipGetErrorString(endc) << "- falling back to M2a manual path.";
                dev.graph_backward = nullptr;
                destroy_partial();
                return false;
            }
            hipError_t inst = hipGraphInstantiate(&dev.graph_backward_exec, dev.graph_backward, nullptr, nullptr, 0);
            if (inst != hipSuccess) {
                qWarning() << "M2b: hipGraphInstantiate(backward) failed on device" << dev.device_id << ":" << hipGetErrorString(inst) << "- falling back to M2a manual path.";
                destroy_partial();
                return false;
            }
            dev.graph_backward_created = true;
            // After swaps this points at the buffer holding the top owned
            // level's utility rows, which the previous device needs.
            dev.d_utilities_boundary = current_util;
        }

        qDebug().noquote() << "M2b: captured forward+backward graphs for device" << dev.device_id
                           << "(levels" << dev.level_begin << ".." << dev.level_end - 1 << ")";
    }
    refreshGpuTelemetrySnapshot(false);
    return true;
}

void HipPCfrSolver::runMultiDeviceTrain(const std::vector<float>& root_reach_probs) {
    // M2a: host-orchestrated synchronous multi-device level-range training.
    // No graph capture. Pinned-host staging for boundary exchange; no peer copies.
    const int total_node_data_size = (int)(ranges[0].size() + ranges[1].size());

    float win_payoff = 1.0f;
    float lose_payoff = -1.0f;

    // Upload root reach to device 0 (owns level 0).
    {
        DeviceBuffers& d0 = device_buffers[0];
        hip_initialize_device(d0.device_id);
        if (d0.d_reach_probs_in) {
            std::vector<uint8_t> root_storage = gpuHostFloatsToStorage(root_reach_probs, precision_.reach);
            hip_copy_to_device(d0.d_reach_probs_in, root_storage.data(),
                               root_storage.size(), d0.device_id);
        }
    }

    // Determine max staging bytes needed for reach/utility/leaf-halo rows.
    size_t max_rows = 0;
    for (int L = 0; L < num_levels; ++L) {
        if ((size_t)h_levels[L].second > max_rows) max_rows = (size_t)h_levels[L].second;
    }
    size_t max_leaf_rows = 0;
    for (int d = 0; d < active_device_count; ++d) {
        const DeviceBuffers& dev = device_buffers[d];
        if ((size_t)dev.local_leaf_count > max_leaf_rows) max_leaf_rows = (size_t)dev.local_leaf_count;
    }
    size_t max_reach_bytes = gpuBufferBytes(precision_.reach, max_rows * (size_t)total_node_data_size);
    size_t max_util_bytes = gpuBufferBytes(precision_.utilities, max_rows * (size_t)total_node_data_size);
    size_t max_leaf_bytes = gpuBufferBytes(precision_.leaf_utilities, max_leaf_rows * (size_t)total_node_data_size);
    size_t staging_bytes = std::max(std::max(max_reach_bytes, max_util_bytes), max_leaf_bytes);
    if (staging_bytes == 0) staging_bytes = 1;

    void* h_stage = hip_allocate_pinned_host(staging_bytes);
    void* h_stage2 = hip_allocate_pinned_host(staging_bytes);

    // Zero utilities/leaf utilities on each device once before loop.
    for (int d = 0; d < active_device_count; ++d) {
        DeviceBuffers& dev = device_buffers[d];
        hip_initialize_device(dev.device_id);
        size_t util_bytes = gpuBufferBytes(precision_.utilities, (size_t)dev.local_max_level_size * (size_t)total_node_data_size);
        if (dev.d_utilities_in && util_bytes > 0) hip_memset_device(dev.d_utilities_in, 0, util_bytes, dev.device_id);
        if (dev.d_utilities_out && util_bytes > 0) hip_memset_device(dev.d_utilities_out, 0, util_bytes, dev.device_id);
        size_t leaf_bytes = gpuBufferBytes(precision_.leaf_utilities, (size_t)dev.local_leaf_count * (size_t)total_node_data_size);
        if (dev.d_leaf_utilities && leaf_bytes > 0) hip_memset_device(dev.d_leaf_utilities, 0, leaf_bytes, dev.device_id);
    }

    // Initial locks sync (mirrors single-device setup): zero per-device
    // regrets/cum, then sparse locked-node uploads.
    for (int d = 0; d < active_device_count; ++d) {
        DeviceBuffers& dev = device_buffers[d];
        if (dev.local_trainable_size <= 0) continue;
        hip_initialize_device(dev.device_id);
        if (dev.d_regrets) hip_memset_device(dev.d_regrets, 0, gpuBufferBytes(precision_.trainable_regrets, (size_t)std::max(1, dev.local_trainable_size)), dev.device_id);
        if (dev.d_cum_strategies) hip_memset_device(dev.d_cum_strategies, 0, gpuBufferBytes(precision_.trainable_cum, (size_t)std::max(1, dev.local_trainable_size)), dev.device_id);
    }
    std::fill(h_locked.begin(), h_locked.end(), 0);
    std::vector<LockedNodeUpload> lock_uploads;
    for (auto const& [key, my_idx] : action_state_map) {
        ActionNode* action_node = key.first;
        int deal = key.second;
        auto trainable = action_node->getTrainable(deal, true, this->use_halffloats);
        if (trainable && trainable->isLocked()) {
            int offset = h_states[my_idx].trainable_offset;
            int action_count = unpack_action_count(h_states[my_idx].packed);
            int range_size = h_states[my_idx].range_size;
            const auto& locked_mask = trainable->getLockedMask();
            const auto& locked_strat = trainable->getAverageStrategy();
            LockedNodeUpload up;
            up.global_offset = offset;
            up.values.assign((size_t)action_count * (size_t)range_size, 0.0f);
            for (int p = 0; p < range_size; ++p) {
                if (locked_mask.empty() || locked_mask[p]) {
                    for (int a = 0; a < action_count; ++a) {
                        int idx = offset + a * range_size + p;
                        if (idx < 0 || idx >= total_trainable_size) continue;
                        h_locked[idx >> 3] |= (1 << (idx & 7));
                        up.values[(size_t)a * (size_t)range_size + (size_t)p] = locked_strat[a * range_size + p];
                    }
                }
            }
            lock_uploads.push_back(std::move(up));
        }
    }
    uploadLockedNodes(lock_uploads);

    // Upload per-device locked bit slices (bit-by-bit; base may be unaligned).
    for (int d = 0; d < active_device_count; ++d) {
        DeviceBuffers& dev = device_buffers[d];
        if (!dev.d_locked || dev.local_trainable_size <= 0) continue;
        hip_initialize_device(dev.device_id);
        int nb = (dev.local_trainable_size + 7) / 8;
        std::vector<uint8_t> slice(nb, 0);
        for (int i = 0; i < dev.local_trainable_size; ++i) {
            int gi = dev.trainable_base + i;
            if (gi < 0 || gi >= total_trainable_size) continue;
            if (h_locked[gi >> 3] & (1 << (gi & 7))) slice[i >> 3] |= (1 << (i & 7));
        }
        hip_copy_to_device(dev.d_locked, slice.data(), (size_t)nb, dev.device_id);
    }

    std::vector<std::vector<PrivateCards>> player_privates(this->player_number);
    player_privates[0] = pcm.getPreflopCards(0);
    player_privates[1] = pcm.getPreflopCards(1);
    BestResponse br = BestResponse(
        player_privates,
        this->player_number, this->pcm, this->rrm, this->deck, this->debug,
        this->color_iso_offset, this->split_round, this->num_threads, this->use_halffloats);

    // M2b: capture one forward + one backward graph per device (best effort).
    // On any failure we keep M2a host-orchestrated manual loops below.
    bool use_graphs = captureMultiDeviceGraphs();
    if (!use_graphs) {
        qWarning() << "M2b: per-device graph capture unavailable; using M2a manual multi-device loops.";
        refreshGpuTelemetrySnapshot(false);
    }

    auto start_time = std::chrono::high_resolution_clock::now();
    auto last_checkpoint_time = start_time;

    for (int iter = 0; iter < iteration_number; ++iter) {
        if (nowstop) break;

        // Sync previous work.
        for (int d = 0; d < active_device_count; ++d) {
            DeviceBuffers& dev = device_buffers[d];
            hip_sync_stream(dev.stream, dev.device_id);
        }

        // Reset leaf utilities for this iteration. Utility ping-pong buffers
        // alias the reach buffers and are zeroed after the forward pass.
        for (int d = 0; d < active_device_count; ++d) {
            DeviceBuffers& dev = device_buffers[d];
            hip_initialize_device(dev.device_id);
            size_t leaf_bytes = gpuBufferBytes(precision_.leaf_utilities, (size_t)dev.local_leaf_count * (size_t)total_node_data_size);
            if (dev.d_leaf_utilities && leaf_bytes > 0) hip_memset_device(dev.d_leaf_utilities, 0, leaf_bytes, dev.device_id);
        }

        // Restore root reach on device 0.
        {
            DeviceBuffers& d0 = device_buffers[0];
            hip_initialize_device(d0.device_id);
            if (d0.d_reach_probs_in) {
                std::vector<uint8_t> root_storage = gpuHostFloatsToStorage(root_reach_probs, precision_.reach);
                hip_copy_to_device(d0.d_reach_probs_in, root_storage.data(),
                                   root_storage.size(), d0.device_id);
            }
        }

        // DCFR coefficients to every device.
        float f_iter = (float)(iter + 1);
        float alpha_coef = powf(f_iter, 1.5f);
        alpha_coef = alpha_coef / (1.0f + alpha_coef);
        float strategy_coef = powf(f_iter / (f_iter + 1.0f), 2.0f);
        float h_dcfr[2] = {alpha_coef, strategy_coef};
        for (int d = 0; d < active_device_count; ++d) {
            DeviceBuffers& dev = device_buffers[d];
            hip_initialize_device(dev.device_id);
            if (dev.d_dcfr_coeffs)
                hip_copy_to_device(dev.d_dcfr_coeffs, h_dcfr, 2 * sizeof(float), dev.device_id);
        }

        // Forward top-down.
        for (int d = 0; d < active_device_count; ++d) {
            DeviceBuffers& dev = device_buffers[d];
            hip_initialize_device(dev.device_id);
            if (use_graphs) {
                // M2b: replay the captured forward graph for this device.
                hipGraphLaunch(dev.graph_forward_exec, dev.stream);
                if (d + 1 < active_device_count) {
                    hip_sync_stream(dev.stream, dev.device_id);
                    DeviceBuffers& nd = device_buffers[d + 1];
                    int nlc = (int)h_levels[nd.level_begin].second;
                    size_t bytes = (size_t)nlc * (size_t)total_node_data_size * gpuBytesPerElement(precision_.reach);
                    if (bytes > 0 && h_stage && nd.d_reach_probs_in && dev.d_reach_boundary) {
                        hip_copy_to_host(h_stage, dev.d_reach_boundary, bytes, dev.device_id);
                        hip_initialize_device(nd.device_id);
                        hip_copy_to_device(nd.d_reach_probs_in, h_stage, bytes, nd.device_id);
                    }
                }
                continue;
            }
            void* current_reach = dev.d_reach_probs_in;
            void* next_reach = dev.d_reach_probs_out;
            for (int L = dev.level_begin; L < dev.level_end; ++L) {
                int level_start_local = h_levels[L].first - dev.state_base;
                int next_global_first = (L + 1 < num_levels) ? h_levels[L + 1].first : (dev.state_base + dev.local_state_count);
                int next_level_start_local = next_global_first - dev.state_base;
                int level_count = h_levels[L].second;

                hip_launch_forward_pass(
                    dev.d_states, dev.local_state_count, level_start_local, level_count, next_level_start_local,
                    dev.d_regrets, dev.d_cum_strategies, current_reach, next_reach,
                    (int)ranges[0].size(), (int)ranges[1].size(),
                    precision_.trainable_regrets, precision_.trainable_cum, precision_.reach,
                    dev.d_range_cards_0, dev.d_range_cards_1, dev.d_locked, dev.stream);

                int sd_start = h_sd_levels[L].first;
                int sd_count = h_sd_levels[L].second;
                if (sd_count > 0 && dev.d_showdowns) {
                    int sd_offset = sd_start - dev.sd_base;
                    if (sd_offset < 0) sd_offset = 0;
                    hip_launch_showdown_pass(
                        dev.d_states, sd_count, dev.d_showdowns + sd_offset, dev.d_showdown_combs,
                        current_reach, dev.d_leaf_utilities,
                        (int)ranges[0].size(), (int)ranges[1].size(),
                        win_payoff, lose_payoff, level_start_local, precision_.reach, precision_.leaf_utilities, dev.stream);
                }

                hip_launch_terminal_pass(
                    dev.d_states, dev.local_state_count, level_count, level_start_local,
                    current_reach, dev.d_leaf_utilities,
                    (int)ranges[0].size(), (int)ranges[1].size(),
                    dev.d_range_cards_0, dev.d_range_cards_1,
                    dev.d_p0_to_p1_map, dev.d_p1_to_p0_map, precision_.reach, precision_.leaf_utilities, dev.stream);

                std::swap(current_reach, next_reach);
            }

            // Boundary exchange to next device.
            if (d + 1 < active_device_count) {
                hip_sync_stream(dev.stream, dev.device_id);
                DeviceBuffers& nd = device_buffers[d + 1];
                int nlc = (int)h_levels[nd.level_begin].second;
                size_t bytes = (size_t)nlc * (size_t)total_node_data_size * gpuBytesPerElement(precision_.reach);
                if (bytes > 0 && h_stage && nd.d_reach_probs_in) {
                    hip_copy_to_host(h_stage, current_reach, bytes, dev.device_id);
                    hip_initialize_device(nd.device_id);
                    hip_copy_to_device(nd.d_reach_probs_in, h_stage, bytes, nd.device_id);
                }
            }
        }

        // Forward pass is complete on all devices: sync streams and zero aliased
        // utility ping-pong buffers across every device BEFORE the bottom-up
        // backward pass starts so boundary utility copies into pd.d_utilities_in
        // are never overwritten.
        for (int d = 0; d < active_device_count; ++d) {
            DeviceBuffers& dev = device_buffers[d];
            hip_sync_stream(dev.stream, dev.device_id);
            hip_initialize_device(dev.device_id);
            size_t util_bytes = gpuBufferBytes(precision_.utilities, (size_t)dev.local_max_level_size * (size_t)total_node_data_size);
            if (dev.d_utilities_in && util_bytes > 0) hip_memset_device(dev.d_utilities_in, 0, util_bytes, dev.device_id);
            if (dev.d_utilities_out && util_bytes > 0) hip_memset_device(dev.d_utilities_out, 0, util_bytes, dev.device_id);
        }

        // Backward bottom-up.
        for (int d = active_device_count - 1; d >= 0; --d) {
            DeviceBuffers& dev = device_buffers[d];
            hip_initialize_device(dev.device_id);
            if (use_graphs) {
                // M2b: replay the captured backward graph for this device.
                hipGraphLaunch(dev.graph_backward_exec, dev.stream);
                if (d > 0) {
                    hip_sync_stream(dev.stream, dev.device_id);
                    DeviceBuffers& pd = device_buffers[d - 1];
                    int nlc = (int)h_levels[dev.level_begin].second;
                    size_t util_bytes = (size_t)nlc * (size_t)total_node_data_size * gpuBytesPerElement(precision_.utilities);
                    if (util_bytes > 0 && h_stage && pd.d_utilities_in && dev.d_utilities_boundary) {
                        hip_copy_to_host(h_stage, dev.d_utilities_boundary, util_bytes, dev.device_id);
                        hip_initialize_device(pd.device_id);
                        hip_copy_to_device(pd.d_utilities_in, h_stage, util_bytes, pd.device_id);
                    }
                    int level_first_state = h_levels[dev.level_begin].first;
                    int global_first_leaf = -1;
                    for (int s = level_first_state; s < level_first_state + nlc && s < (int)h_states.size(); ++s) {
                        int nt = unpack_node_type(h_states[s].packed);
                        if (nt == 1 || nt == 2) { global_first_leaf = h_states[s].child_start_idx; break; }
                    }
                    if (global_first_leaf >= 0) {
                        int leaves_in_level = 0;
                        for (int s = level_first_state; s < level_first_state + nlc && s < (int)h_states.size(); ++s) {
                            int nt = unpack_node_type(h_states[s].packed);
                            if (nt == 1 || nt == 2) leaves_in_level++;
                        }
                        if (leaves_in_level > 0) {
                            int src_off = global_first_leaf - dev.leaf_base;
                            int dst_off = global_first_leaf - pd.leaf_base;
                            size_t lb = (size_t)leaves_in_level * (size_t)total_node_data_size * gpuBytesPerElement(precision_.leaf_utilities);
                            if (src_off >= 0 && dst_off >= 0 && h_stage2 && pd.d_leaf_utilities) {
                                const char* srcp = (const char*)dev.d_leaf_utilities + gpuRowStrideBytes(precision_.leaf_utilities, (size_t)src_off * (size_t)total_node_data_size);
                                hip_copy_to_host(h_stage2, srcp, lb, dev.device_id);
                                hip_initialize_device(pd.device_id);
                                char* dstp = (char*)pd.d_leaf_utilities + gpuRowStrideBytes(precision_.leaf_utilities, (size_t)dst_off * (size_t)total_node_data_size);
                                hip_copy_to_device(dstp, h_stage2, lb, pd.device_id);
                            }
                        }
                    }
                }
                continue;
            }
            void* current_util = dev.d_utilities_in;
            void* next_util = dev.d_utilities_out;
            for (int L = dev.level_end - 1; L >= dev.level_begin; --L) {
                int level_start_local = h_levels[L].first - dev.state_base;
                int next_global_first = (L + 1 < num_levels) ? h_levels[L + 1].first : (dev.state_base + dev.local_state_count);
                int next_level_start_local = next_global_first - dev.state_base;
                int level_count = h_levels[L].second;

                hip_launch_backward_pass(
                    dev.d_states, dev.local_state_count, level_start_local, level_count,
                    dev.d_regrets, dev.d_cum_strategies,
                    nullptr, dev.d_leaf_utilities, current_util, next_util, next_level_start_local,
                    (int)ranges[0].size(), (int)ranges[1].size(),
                    dev.d_range_cards_0, dev.d_range_cards_1, dev.d_dcfr_coeffs,
                    precision_.trainable_regrets, precision_.trainable_cum, precision_.reach,
                    precision_.utilities, precision_.leaf_utilities, dev.d_locked,
                    dev.stream);

                std::swap(current_util, next_util);
            }

            if (d > 0) {
                hip_sync_stream(dev.stream, dev.device_id);
                DeviceBuffers& pd = device_buffers[d - 1];

                // (a) utilities boundary: rows of first owned level of d.
                int nlc = (int)h_levels[dev.level_begin].second;
                size_t util_bytes = (size_t)nlc * (size_t)total_node_data_size * gpuBytesPerElement(precision_.utilities);
                if (util_bytes > 0 && h_stage && pd.d_utilities_in) {
                    hip_copy_to_host(h_stage, current_util, util_bytes, dev.device_id);
                    hip_initialize_device(pd.device_id);
                    hip_copy_to_device(pd.d_utilities_in, h_stage, util_bytes, pd.device_id);
                }

                // (b) leaf-utilities halo for leaves in level dev.level_begin.
                int level_first_state = h_levels[dev.level_begin].first;
                int global_first_leaf = -1;
                for (int s = level_first_state; s < level_first_state + nlc && s < (int)h_states.size(); ++s) {
                    int nt = unpack_node_type(h_states[s].packed);
                    if (nt == 1 || nt == 2) { global_first_leaf = h_states[s].child_start_idx; break; }
                }
                if (global_first_leaf >= 0) {
                    int leaves_in_level = 0;
                    for (int s = level_first_state; s < level_first_state + nlc && s < (int)h_states.size(); ++s) {
                        int nt = unpack_node_type(h_states[s].packed);
                        if (nt == 1 || nt == 2) leaves_in_level++;
                    }
                    if (leaves_in_level > 0) {
                        int src_off = global_first_leaf - dev.leaf_base;
                        int dst_off = global_first_leaf - pd.leaf_base;
                        size_t lb = (size_t)leaves_in_level * (size_t)total_node_data_size * gpuBytesPerElement(precision_.leaf_utilities);
                        if (src_off >= 0 && dst_off >= 0 && h_stage2 && pd.d_leaf_utilities) {
                            const char* srcp = (const char*)dev.d_leaf_utilities + gpuRowStrideBytes(precision_.leaf_utilities, (size_t)src_off * (size_t)total_node_data_size);
                            hip_copy_to_host(h_stage2, srcp, lb, dev.device_id);
                            hip_initialize_device(pd.device_id);
                            char* dstp = (char*)pd.d_leaf_utilities + gpuRowStrideBytes(precision_.leaf_utilities, (size_t)dst_off * (size_t)total_node_data_size);
                            hip_copy_to_device(dstp, h_stage2, lb, pd.device_id);
                        }
                    }
                }
            }
        }

        // Sync all device streams.
        for (int d = 0; d < active_device_count; ++d) {
            DeviceBuffers& dev = device_buffers[d];
            hip_sync_stream(dev.stream, dev.device_id);
        }

        // Heartbeat.
        if (iter % print_interval == 0 || iter % 5 == 0) {
            hipDeviceSynchronize();
            std::this_thread::sleep_for(std::chrono::milliseconds(2));
        }

        if (iter > 0 && iter % print_interval == 0) {
            auto current_time = std::chrono::high_resolution_clock::now();
            std::chrono::duration<double> block_duration = current_time - last_checkpoint_time;
            std::chrono::duration<double> total_duration = current_time - start_time;
            double block_avg = block_duration.count() / print_interval;
            double total_avg = total_duration.count() / iter;
            qDebug().noquote() << "Iteration " << iter << " GTO solve in progress...\n"
                << "  -> Last " << print_interval << " iters: "
                << block_duration.count() << "s "
                << "(" << block_avg << " s/iter)\n"
                << "  -> Total avg so far: " << total_avg << " s/iter\n"
                << "  -> Total duration so far: " << total_duration.count() << "s";
            this->last_iteration = iter;
            last_checkpoint_time = current_time;
        }

        if (iter > 0 && iter % print_interval == 0) {
            syncStrategiesToCpuTree();
            calculateEvs();
            float exploitability = br.printExploitability(tree->getRoot(), iter, tree->getRoot()->getPot(), initial_board_long);
            this->last_exploitability = exploitability;
            this->last_iteration = iter;
            if (this->accuracy > 0.0f && exploitability <= this->accuracy) {
                qDebug().noquote() << "Target accuracy of " << this->accuracy << "% reached (current exploitability: " << exploitability << "%). Stopping solver early.";
                break;
            }
        }
    }

    qDebug().noquote() << "Solve finished";
    syncStrategiesToCpuTree();
    calculateEvs();
    float final_exploitability = br.printExploitability(tree->getRoot(), iteration_number, tree->getRoot()->getPot(), initial_board_long);
    this->last_exploitability = final_exploitability;
    this->last_iteration = iteration_number;

    if (h_stage) hip_free_pinned_host(h_stage);
    if (h_stage2) hip_free_pinned_host(h_stage2);

    freeDeviceMemory();
}

void HipPCfrSolver::stop() {
    nowstop = true;
}

void HipPCfrSolver::logDetectedGpuDevices() {
    int count = hip_get_device_count();
    if (count <= 0) {
        qWarning() << "HIP device query failed or no HIP devices detected; count =" << count;
        return;
    }
    qDebug().noquote() << "Detected" << count << "HIP GPU device(s):";
    for (int i = 0; i < count; ++i) {
        char name[256] = {0};
        char arch[128] = {0};
        size_t vram = 0;
        if (hip_get_device_info(i, name, sizeof(name), arch, sizeof(arch), &vram)) {
            double vram_gib = (double)vram / (1024.0 * 1024.0 * 1024.0);
            qDebug().noquote() << "  [" << i << "]" << name << "arch=" << arch
                               << "VRAM=" << QString::number(vram_gib, 'f', 2) << "GiB";
        } else {
            qWarning() << "  [" << i << "] failed to query HIP device properties";
        }
    }
}

HipPCfrSolver::GpuVramEstimate HipPCfrSolver::estimateGpuVram() const {
    GpuVramEstimate est;
    int total_node_data_size = (int)(ranges[0].size() + ranges[1].size());
    int max_level_size = 0;
    for (const auto& pair : h_levels) {
        if (pair.second > max_level_size) max_level_size = pair.second;
    }

    est.states_bytes = h_states.size() * sizeof(GpuState);
    est.regrets_bytes = gpuBufferBytes(precision_.trainable_regrets, (size_t)total_trainable_size);
    est.cum_strategies_bytes = gpuBufferBytes(precision_.trainable_cum, (size_t)total_trainable_size);
    est.locked_bytes = (size_t)std::max(1, (total_trainable_size + 7) / 8);
    size_t reach_level_bytes = gpuBufferBytes(precision_.reach, (size_t)max_level_size * (size_t)total_node_data_size);
    size_t util_level_bytes = gpuBufferBytes(precision_.utilities, (size_t)max_level_size * (size_t)total_node_data_size);
    size_t pingpong_scratch = std::max(reach_level_bytes, util_level_bytes) * 2;
    est.reach_bytes = pingpong_scratch + gpuBufferBytes(precision_.reach, (size_t)total_node_data_size);
    est.utilities_bytes = 0;
    est.leaf_utilities_bytes = gpuBufferBytes(precision_.leaf_utilities, (size_t)total_leaf_nodes * (size_t)total_node_data_size);
    est.showdown_bytes = h_showdowns.size() * sizeof(ShowdownPrecalc)
        + h_showdown_combs.size() * sizeof(GpuShowdownComb);
    est.map_bytes = (size_t)total_node_data_size * (sizeof(GpuRangeCard) + sizeof(int));
    est.total_bytes = est.states_bytes + est.regrets_bytes + est.cum_strategies_bytes + est.locked_bytes
        + est.reach_bytes + est.utilities_bytes + est.leaf_utilities_bytes
        + est.showdown_bytes + est.map_bytes;
    est.turn_chunk_k = turn_chunk_decision_.k;
    est.unchunked_scratch_bytes = turn_chunk_decision_.unchunked_scratch_bytes;
    est.chunked_scratch_bytes = pingpong_scratch + est.leaf_utilities_bytes;

    est.active_device_count = std::max(1, active_device_count);
    if (est.active_device_count > 1) {
        est.per_device_bytes.reserve(est.active_device_count);
        for (int d = 0; d < est.active_device_count; ++d) {
            size_t slice_bytes;
            if (d < (int)device_buffers.size()) {
                const DeviceBuffers& dev = device_buffers[d];
                size_t local_train_bytes = gpuBufferBytes(precision_.trainable_regrets, (size_t)std::max(1, dev.local_trainable_size));
                size_t local_cum_bytes = gpuBufferBytes(precision_.trainable_cum, (size_t)std::max(1, dev.local_trainable_size));
                size_t local_locked_bytes = (size_t)std::max(1, (dev.local_trainable_size + 7) / 8);
                size_t reach_bytes = gpuBufferBytes(precision_.reach, (size_t)std::max(1, dev.local_max_level_size) * (size_t)total_node_data_size);
                size_t util_bytes = gpuBufferBytes(precision_.utilities, (size_t)std::max(1, dev.local_max_level_size) * (size_t)total_node_data_size);
                size_t leaf_bytes = gpuBufferBytes(precision_.leaf_utilities, (size_t)std::max(1, dev.local_leaf_count) * (size_t)total_node_data_size);
                slice_bytes = (size_t)std::max(1, dev.local_state_count) * sizeof(GpuState)
                    + local_train_bytes + local_cum_bytes + local_locked_bytes
                    + 2 * std::max(reach_bytes, util_bytes) + leaf_bytes
                    + (d == 0 ? gpuBufferBytes(precision_.reach, (size_t)total_node_data_size) : 0)
                    + (size_t)dev.sd_count * sizeof(ShowdownPrecalc)
                    + h_showdown_combs.size() * sizeof(GpuShowdownComb)
                    + (size_t)total_node_data_size * sizeof(GpuRangeCard)
                    + (size_t)total_node_data_size * sizeof(int)
                    + 2 * h_levels.size() * sizeof(int)
                    + 2 * sizeof(float);
            } else {
                slice_bytes = est.total_bytes / (size_t)est.active_device_count;
            }
            est.per_device_bytes.push_back(slice_bytes);
            est.combined_demand_bytes += slice_bytes;
        }
    } else {
        est.per_device_bytes.push_back(est.total_bytes);
        est.combined_demand_bytes = est.total_bytes;
    }
    return est;
}

namespace {
struct TreeVramCounts {
    std::vector<uint64_t> states;
    std::vector<uint64_t> trainable;
    std::vector<uint64_t> leaves;
    std::vector<uint64_t> showdowns;
};

static void estimateTreeVramRecursive(
    const std::shared_ptr<GameTreeNode>& node,
    int depth,
    uint64_t deal_mult,
    int remaining_deck,
    const std::vector<int>& range_sizes,
    TreeVramCounts& out)
{
    if (!node) return;
    if ((size_t)depth >= out.states.size()) {
        size_t new_size = (size_t)depth + 1;
        out.states.resize(new_size, 0);
        out.trainable.resize(new_size, 0);
        out.leaves.resize(new_size, 0);
        out.showdowns.resize(new_size, 0);
    }
    out.states[depth] += deal_mult;

    switch (node->getType()) {
    case GameTreeNode::ACTION: {
        auto action_node = std::dynamic_pointer_cast<ActionNode>(node);
        int player = action_node->getPlayer();
        int rsize = (player >= 0 && player < (int)range_sizes.size()) ? range_sizes[player] : 0;
        uint64_t child_count = action_node->getChildrens().size();
        out.trainable[depth] += deal_mult * child_count * (uint64_t)rsize;
        for (const auto& child : action_node->getChildrens()) {
            estimateTreeVramRecursive(child, depth + 1, deal_mult, remaining_deck, range_sizes, out);
        }
        break;
    }
    case GameTreeNode::CHANCE: {
        auto chance_node = std::dynamic_pointer_cast<ChanceNode>(node);
        int valid_cards = std::min((int)chance_node->getCards().size(), std::max(0, remaining_deck));
        if (valid_cards > 0) {
            uint64_t next_mult = deal_mult * (uint64_t)valid_cards;
            estimateTreeVramRecursive(chance_node->getChildren(), depth + 1, next_mult, remaining_deck - 1, range_sizes, out);
        }
        break;
    }
    case GameTreeNode::SHOWDOWN:
        out.leaves[depth] += deal_mult;
        out.showdowns[depth] += deal_mult;
        break;
    case GameTreeNode::TERMINAL:
        out.leaves[depth] += deal_mult;
        break;
    }
}
} // namespace

HipPCfrSolver::GpuVramEstimate HipPCfrSolver::estimateGpuVramForTree(
    const std::shared_ptr<GameTree>& tree,
    int range0_size,
    int range1_size,
    int deck_size,
    int initial_board_size,
    const GpuPrecisionConfig& precision,
    int active_device_count,
    const std::vector<size_t>& device_free_bytes)
{
    GpuVramEstimate est;
    if (!tree || !tree->getRoot()) {
        est.active_device_count = std::max(1, active_device_count);
        est.per_device_bytes.push_back(0);
        return est;
    }

    int total_node_data_size = range0_size + range1_size;
    std::vector<int> range_sizes{range0_size, range1_size};
    int remaining_deck = std::max(0, deck_size - initial_board_size);

    TreeVramCounts counts;
    estimateTreeVramRecursive(tree->getRoot(), 0, 1, remaining_deck, range_sizes, counts);

    int num_levels = (int)counts.states.size();
    uint64_t total_states = 0;
    uint64_t total_trainable = 0;
    uint64_t total_leaves = 0;
    uint64_t total_showdowns = 0;
    uint64_t max_level_size = 0;
    for (int L = 0; L < num_levels; ++L) {
        total_states += counts.states[L];
        total_trainable += counts.trainable[L];
        total_leaves += counts.leaves[L];
        total_showdowns += counts.showdowns[L];
        if (counts.states[L] > max_level_size) max_level_size = counts.states[L];
    }

    uint64_t unique_boards = 0;
    if (total_showdowns > 0) {
        if (initial_board_size <= 3 && remaining_deck >= 2) {
            unique_boards = (uint64_t)remaining_deck * (uint64_t)(remaining_deck - 1) / 2;
        } else if (initial_board_size == 4 && remaining_deck >= 1) {
            unique_boards = (uint64_t)remaining_deck;
        } else {
            unique_boards = 1;
        }
    }
    uint64_t showdown_comb_estimate = unique_boards * (uint64_t)(range0_size + range1_size);

    est.states_bytes = (size_t)total_states * sizeof(GpuState);
    est.regrets_bytes = gpuBufferBytes(precision.trainable_regrets, (size_t)total_trainable);
    est.cum_strategies_bytes = gpuBufferBytes(precision.trainable_cum, (size_t)total_trainable);
    est.locked_bytes = (size_t)std::max<size_t>(1, (total_trainable + 7) / 8);
    // Part 1 + Part 2: reach/utility ping-pong buffers are aliased onto one
    // shared pair, and BOTH ping-pong scratch AND leaf_utilities shrink by Kx
    // under 3-phase turn chunking.
    size_t reach_level_bytes = gpuBufferBytes(precision.reach, (size_t)max_level_size * (size_t)total_node_data_size);
    size_t util_level_bytes = gpuBufferBytes(precision.utilities, (size_t)max_level_size * (size_t)total_node_data_size);
    const size_t unchunked_pingpong = std::max(reach_level_bytes, util_level_bytes) * 2;
    const size_t unchunked_leaf = gpuBufferBytes(precision.leaf_utilities, (size_t)total_leaves * (size_t)total_node_data_size);
    const size_t unchunked_scratch = unchunked_pingpong + unchunked_leaf;
    const size_t root_reach_bytes = gpuBufferBytes(precision.reach, (size_t)total_node_data_size);
    est.utilities_bytes = 0;
    est.showdown_bytes = (size_t)total_showdowns * sizeof(ShowdownPrecalc)
        + (size_t)showdown_comb_estimate * sizeof(GpuShowdownComb);
    est.map_bytes = (size_t)total_node_data_size * (sizeof(GpuRangeCard) + sizeof(int));

    est.active_device_count = std::max(1, active_device_count);
    size_t cap95_bytes = 0;
    if (!device_free_bytes.empty()) {
        cap95_bytes = (size_t)((double)device_free_bytes[0] * 0.95);
    } else {
        size_t free_b = 0, total_b = 0;
        if (hipMemGetInfo(&free_b, &total_b) == hipSuccess) {
            cap95_bytes = (size_t)((double)free_b * 0.95);
        }
    }
    const size_t persistent_bytes = est.states_bytes + est.regrets_bytes + est.cum_strategies_bytes
        + est.locked_bytes + est.showdown_bytes + est.map_bytes + root_reach_bytes;
    const bool is_flop_tree = (initial_board_size == 3);
    AdaptiveTurnChunkDecision dec = chooseAdaptiveTurnChunkK(
        persistent_bytes,
        unchunked_scratch,
        cap95_bytes,
        is_flop_tree,
        est.active_device_count);
    est.turn_chunk_k = dec.k;
    est.unchunked_scratch_bytes = unchunked_scratch;
    const size_t chunked_pingpong = ceilDivSize(unchunked_pingpong, (size_t)std::max(1, est.turn_chunk_k));
    const size_t chunked_leaf = ceilDivSize(unchunked_leaf, (size_t)std::max(1, est.turn_chunk_k));
    est.chunked_scratch_bytes = chunked_pingpong + chunked_leaf;
    est.reach_bytes = chunked_pingpong + root_reach_bytes;
    est.leaf_utilities_bytes = chunked_leaf;
    est.total_bytes = persistent_bytes + est.chunked_scratch_bytes;
    if (est.active_device_count > 1 && num_levels >= est.active_device_count) {
        LevelPartitionInput in;
        in.states = counts.states;
        in.trainable = counts.trainable;
        in.leaves = counts.leaves;
        in.showdowns = counts.showdowns;
        in.total_node_data_size = (size_t)total_node_data_size;
        in.precision = precision;
        in.showdown_comb_count = (size_t)showdown_comb_estimate;
        in.active_device_count = est.active_device_count;
        in.device_free_bytes = device_free_bytes;

        std::vector<int> level_begin, level_end;
        std::vector<size_t> slice_bytes;
        computeFreeVramAwareLevelPartition(in, level_begin, level_end, &slice_bytes);

        est.per_device_bytes.reserve(est.active_device_count);
        for (int d = 0; d < est.active_device_count; ++d) {
            size_t slice_bytes_d = (d < (int)slice_bytes.size()) ? slice_bytes[d] : 0;
            est.per_device_bytes.push_back(slice_bytes_d);
            est.combined_demand_bytes += slice_bytes_d;
        }
    } else {
        est.active_device_count = 1;
        est.per_device_bytes.push_back(est.total_bytes);
        est.combined_demand_bytes = est.total_bytes;
    }
    return est;
}

void HipPCfrSolver::printExpectedVramUsage() {
    int total_node_data_size = ranges[0].size() + ranges[1].size();

    // 1. Calculate bytes for each discrete allocation (per-family formats)
    size_t states_bytes = h_states.size() * sizeof(GpuState);
    size_t regrets_bytes = gpuBufferBytes(precision_.trainable_regrets, (size_t)total_trainable_size);
    size_t cum_strategies_bytes = gpuBufferBytes(precision_.trainable_cum, (size_t)total_trainable_size);
    size_t locked_bytes = (size_t)std::max(1, (total_trainable_size + 7) / 8);

    int max_level_size = 0;
    for (const auto& pair : h_levels) {
        if (pair.second > max_level_size) max_level_size = pair.second;
    }
    
    // Part 1 + Part 2: h_levels and total_leaf_nodes already reflect actual
    // allocated chunked dimensions when use_turn_chunking_ is active.
    size_t root_reach_probs_bytes = gpuBufferBytes(precision_.reach, (size_t)total_node_data_size);
    size_t reach_level_bytes = gpuBufferBytes(precision_.reach, (size_t)max_level_size * (size_t)total_node_data_size);
    size_t util_level_bytes = gpuBufferBytes(precision_.utilities, (size_t)max_level_size * (size_t)total_node_data_size);
    size_t scratch_bytes = std::max(reach_level_bytes, util_level_bytes) * 2;
    size_t reach_probs_bytes = scratch_bytes + root_reach_probs_bytes;

    // leaf utilities (already chunk-sized when use_turn_chunking_ is true)
    size_t utilities_bytes = gpuBufferBytes(precision_.leaf_utilities, (size_t)total_leaf_nodes * (size_t)total_node_data_size);
    if (use_turn_chunking_) {
        utilities_bytes += gpuBufferBytes(precision_.leaf_utilities, (size_t)std::max(1, flop_leaf_count_) * (size_t)total_node_data_size);
        utilities_bytes += gpuBufferBytes(precision_.reach, (size_t)std::max(1, num_turn_chances_) * (size_t)total_node_data_size);
        utilities_bytes += (size_t)std::max(1, num_turn_chances_) * (size_t)total_node_data_size * sizeof(float);
    }
    turn_chunk_decision_.chunked_scratch_bytes = scratch_bytes + utilities_bytes;

    size_t showdowns_bytes = h_showdowns.size() * sizeof(ShowdownPrecalc);
    size_t showdown_combs_bytes = h_showdown_combs.size() * sizeof(GpuShowdownComb);

    size_t map_bytes = (ranges[0].size() + ranges[1].size()) * (sizeof(GpuRangeCard) + sizeof(int));

    size_t total_bytes = states_bytes + regrets_bytes + 
        cum_strategies_bytes + locked_bytes + reach_probs_bytes + utilities_bytes + 
        showdowns_bytes + showdown_combs_bytes + map_bytes;

    double total_mb = static_cast<double>(total_bytes) / (1024.0 * 1024.0);
    double total_gb = total_mb / 1024.0;

    qDebug().noquote() << "==================================================";
    qDebug().noquote() << "          VRAM OCCUPATION PREDICTION             ";
    qDebug().noquote() << "==================================================";
    qDebug().noquote() << "Precision Preset:        " << gpuPrecisionPresetName(precision_preset_);
    qDebug().noquote() << "  trainable_regrets: " << gpuStorageFormatName(precision_.trainable_regrets)
                       << "  trainable_cum: " << gpuStorageFormatName(precision_.trainable_cum)
                       << "  reach: " << gpuStorageFormatName(precision_.reach)
                       << "  utilities: " << gpuStorageFormatName(precision_.utilities)
                       << "  leaf_utilities: " << gpuStorageFormatName(precision_.leaf_utilities);
    qDebug().noquote() << "Total Game States:       " << h_states.size();
    qDebug().noquote() << "Total Trainable Slots:   " << total_trainable_size;
    qDebug().noquote() << "Turn Chunk K:            " << turn_chunk_decision_.k
                       << " (auto=" << (turn_chunk_decision_.requested_auto ? "yes" : "no") << ")";
    qDebug().noquote() << "Scratch Bytes:           "
                       << static_cast<double>(turn_chunk_decision_.unchunked_scratch_bytes) / (1024.0 * 1024.0)
                       << " MB -> "
                       << static_cast<double>(turn_chunk_decision_.chunked_scratch_bytes) / (1024.0 * 1024.0)
                       << " MB";
    qDebug().noquote() << "Private Hand Combos:     " << total_node_data_size << " (Ranges OOP + IP)";
    qDebug().noquote() << "------------------------------------------------------------------------------------------";
    qDebug().noquote() << "d_states Buffer:         " << static_cast<double>(states_bytes) / (1024.0 * 1024.0) << " MB";
    qDebug().noquote() << "d_regrets Buffer:        " << static_cast<double>(regrets_bytes) / (1024.0 * 1024.0) << " MB";
    qDebug().noquote() << "d_cum_strategies Buffer: " << static_cast<double>(cum_strategies_bytes) / (1024.0 * 1024.0) << " MB";
    qDebug().noquote() << "d_locked Buffer:         " << static_cast<double>(locked_bytes) / (1024.0 * 1024.0) << " MB";
    qDebug().noquote() << "d_scratch_a/b Buffer:    " << static_cast<double>(scratch_bytes) / (1024.0 * 1024.0) << " MB";
    qDebug().noquote() << "d_leaf_utilities Buffer: " << static_cast<double>(utilities_bytes) / (1024.0 * 1024.0) << " MB";
    qDebug().noquote() << "Showdown Precalc Buffers:" << static_cast<double>(showdowns_bytes + showdown_combs_bytes) / (1024.0 * 1024.0) << " MB";
    qDebug().noquote() << "Misc (Maps) Buffers:       " << static_cast<double>(map_bytes) / (1024.0 * 1024.0) << " MB";
    qDebug().noquote() << "------------------------------------------------------------------------------------------";
    qDebug().noquote() << "ESTIMATED TOTAL DEMAND:  " << total_mb << " MB (" << total_gb << " GB)";
    qDebug().noquote() << "==================================================\n";

    size_t free_byte;
    size_t total_byte;
    hipError_t hip_status = hipMemGetInfo(&free_byte, &total_byte);

    if (hipSuccess != hip_status) {
        throw std::runtime_error(
            std::string("VRAM check failed: hipMemGetInfo() returned an error (") +
            hipGetErrorString(hip_status) +
            ") for the active GPU device. Cannot verify available VRAM for the " +
            std::string(gpuPrecisionPresetName(precision_preset_)) +
            " precision preset. Try lowering the precision (fp32 -> fp16/bf16/mixed_fp8), "
            "reducing bet sizes, or enabling multi-GPU if more than one GPU is present.");
    }
    
    double free_gb = static_cast<double>(free_byte) / (1024.0 * 1024.0 * 1024.0);
    double threshold_gb = free_gb * 0.95;

    if (active_device_count > 1) {
        // M3: whole-tree estimate is NOT the per-device footprint in multi-GPU
        // mode. Per-device slice check below is authoritative; only warn here.
        if (total_gb > threshold_gb) {
            qDebug().noquote() << "M3: note - single-GPU whole-tree estimate (" << total_gb
                               << " GB) exceeds device 0 free VRAM cap (" << threshold_gb
                               << " GB); checking per-device slices instead.";
        }
    } else if (total_gb > threshold_gb) {
        char buf[1024];
        snprintf(buf, sizeof(buf),
            "GPU VRAM overflow: device %d requires %.2f GB but only %.2f GB is available "
            "(95%% free-VRAM cap of %.2f GB free). Current precision preset: %s. "
            "To fit: lower the precision (fp32 -> fp16/bf16/mixed_fp8), "
            "%s, or reduce bet sizes.",
            device_buffers.empty() ? 0 : device_buffers[0].device_id,
            total_gb, threshold_gb, free_gb,
            gpuPrecisionPresetName(precision_preset_),
            (active_device_count > 1 ? "rebalance across the active GPUs"
                                     : "enable multi-GPU (more than one GPU detected)"));
        throw std::runtime_error(buf);
    }

    // M3: per-device slice VRAM prediction when multi-device is active.
    if (active_device_count > 1) {
        qDebug().noquote() << "==================================================";
        qDebug().noquote() << "     M3 PER-DEVICE VRAM SLICE PREDICTION        ";
        qDebug().noquote() << "==================================================";
        for (int d = 0; d < active_device_count; ++d) {
            const DeviceBuffers& dev = device_buffers[d];
            size_t local_train_bytes = gpuBufferBytes(precision_.trainable_regrets, (size_t)std::max(1, dev.local_trainable_size));
            size_t local_cum_bytes = gpuBufferBytes(precision_.trainable_cum, (size_t)std::max(1, dev.local_trainable_size));
            size_t local_locked_bytes = (size_t)std::max(1, (dev.local_trainable_size + 7) / 8);
            size_t reach_bytes = gpuBufferBytes(precision_.reach, (size_t)std::max(1, dev.local_max_level_size) * (size_t)total_node_data_size);
            size_t util_bytes = gpuBufferBytes(precision_.utilities, (size_t)std::max(1, dev.local_max_level_size) * (size_t)total_node_data_size);
            size_t leaf_bytes = gpuBufferBytes(precision_.leaf_utilities, (size_t)std::max(1, dev.local_leaf_count) * (size_t)total_node_data_size);
            size_t slice_bytes = (size_t)std::max(1, dev.local_state_count) * sizeof(GpuState)
                + local_train_bytes + local_cum_bytes + local_locked_bytes
                + 2 * std::max(reach_bytes, util_bytes) + leaf_bytes
                + (d == 0 ? gpuBufferBytes(precision_.reach, (size_t)total_node_data_size) : 0)
                + (size_t)dev.sd_count * sizeof(ShowdownPrecalc)
                + h_showdown_combs.size() * sizeof(GpuShowdownComb)
                + (ranges[0].size() + ranges[1].size()) * sizeof(GpuRangeCard)
                + (ranges[0].size() + ranges[1].size()) * sizeof(int)
                + 2 * h_levels.size() * sizeof(int)
                + 2 * sizeof(float);
            double slice_mib = (double)slice_bytes / (1024.0 * 1024.0);
            double slice_gib = slice_mib / 1024.0;
            hip_initialize_device(dev.device_id);
            size_t dev_free = 0, dev_total = 0;
            hipError_t st = hipMemGetInfo(&dev_free, &dev_total);
            double dev_free_gib = (double)dev_free / (1024.0 * 1024.0 * 1024.0);
            double dev_cap = dev_free_gib * 0.95;
            qDebug().noquote() << "  device" << dev.device_id
                               << "levels" << dev.level_begin << ".." << dev.level_end - 1
                               << "slice=" << QString::number(slice_mib, 'f', 1) << "MiB ("
                               << QString::number(slice_gib, 'f', 2) << "GiB)"
                               << "free=" << QString::number(dev_free_gib, 'f', 2) << "GiB"
                               << "cap95=" << QString::number(dev_cap, 'f', 2) << "GiB";
            if (st != hipSuccess) {
                throw std::runtime_error(
                    std::string("VRAM check failed: hipMemGetInfo() returned an error (") +
                    hipGetErrorString(st) + ") on GPU device " +
                    std::to_string(dev.device_id) + " (multi-GPU mode). "
                    "Current precision preset: " +
                    std::string(gpuPrecisionPresetName(precision_preset_)) +
                    ". Try lowering the precision (fp32 -> fp16/bf16/mixed_fp8) or reducing bet sizes.");
            }
            if (slice_gib > dev_cap) {
                char buf[1024];
                snprintf(buf, sizeof(buf),
                    "GPU VRAM overflow: device %d estimated slice requires %.2f GB but only "
                    "%.2f GB is available (95%% free-VRAM cap of %.2f GB free). "
                    "Current precision preset: %s. To fit: lower the precision "
                    "(fp32 -> fp16/bf16/mixed_fp8), rebalance across the active GPUs, "
                    "or reduce bet sizes.",
                    dev.device_id, slice_gib, dev_cap, dev_free_gib,
                    gpuPrecisionPresetName(precision_preset_));
                throw std::runtime_error(buf);
            }
        }
        qDebug().noquote() << "==================================================\n";
    }
}

// In src/solver/HipPCfrSolver.cpp

void HipPCfrSolver::syncStrategiesToCpuTree() {
    std::lock_guard<std::mutex> cpu_tree_lock(cpu_tree_mutex_);
    if (device_buffers.empty()) return;

    // Sync all active device streams first.
    for (int d = 0; d < active_device_count; ++d) {
        DeviceBuffers& dev = device_buffers[d];
        hip_initialize_device(dev.device_id);
        hip_sync_stream(dev.stream, dev.device_id);
    }

    // Flatten action entries once (metadata only, no full-tree float buffers).
    struct ActionEntry {
        ActionNode* node;
        int deal;
        int trainable_offset;
        int action_count;
        int range_size;
    };
    std::vector<ActionEntry> entries;
    entries.reserve(action_state_map.size());
    for (const auto& kv : action_state_map) {
        int state_idx = kv.second;
        entries.push_back(ActionEntry{
            kv.first.first,
            kv.first.second,
            h_states[state_idx].trainable_offset,
            unpack_action_count(h_states[state_idx].packed),
            h_states[state_idx].range_size});
    }

    float max_cs = -999.0f, min_cs = 999.0f;
    long long non_zero_count = 0;
    long long total_scanned = 0;

    // Stream one active device at a time: its compressed cum buffer is the only
    // device-wide host allocation live, and it is freed before moving on.
    for (int d = 0; d < active_device_count; ++d) {
        DeviceBuffers& dev = device_buffers[d];
        if (dev.local_trainable_size <= 0 || !dev.d_cum_strategies) continue;
        int device_id = dev.device_id;
        int dev_begin = dev.trainable_base;
        int dev_end = std::min(total_trainable_size, dev.trainable_base + dev.local_trainable_size);
        if (dev_end <= dev_begin) continue;
        int n = dev_end - dev_begin;
        hip_initialize_device(device_id);

        size_t cum_bytes = gpuBufferBytes(precision_.trainable_cum, (size_t)n);
        std::vector<uint8_t> cum_storage(cum_bytes);
        hip_copy_to_host(cum_storage.data(), dev.d_cum_strategies, cum_bytes, device_id);

#pragma omp parallel for schedule(dynamic)
        for (size_t idx = 0; idx < entries.size(); ++idx) {
            const ActionEntry& entry = entries[idx];
            int trainable_offset = entry.trainable_offset;
            if (trainable_offset < dev_begin || trainable_offset >= dev_end) continue;
            size_t count = (size_t)entry.action_count * (size_t)entry.range_size;
            if (count == 0) continue;
            size_t local_off = (size_t)(trainable_offset - dev_begin);
            if (local_off + count > (size_t)n) continue;
            size_t byte_off = gpuBufferBytes(precision_.trainable_cum, local_off);
            std::vector<float> cum_strat = gpuStorageToHostFloats(
                cum_storage.data() + byte_off, count, precision_.trainable_cum);
            auto trainable = entry.node->getTrainable(entry.deal, true, this->use_halffloats);
            if (trainable) {
                trainable->setCumRegrets(cum_strat);
            }
        }

        // Cheap debug stats over this device's compressed slice only.
        if (this->debug) {
            std::vector<float> dev_floats = gpuStorageToHostFloats(cum_storage.data(), (size_t)n, precision_.trainable_cum);
            for (int i = 0; i < n; ++i) {
                float val = dev_floats[i];
                if (val > max_cs) max_cs = val;
                if (val < min_cs) min_cs = val;
                if (val != 0.0f) non_zero_count++;
            }
            total_scanned += n;
        }
    }

    if (this->debug) {
        qDebug().noquote() << "DEBUG SYNC: cum strategies stats: max=" << max_cs << ", min=" << min_cs
                           << ", non-zero count=" << non_zero_count << "/" << total_scanned;
    }
}


// Inherited methods dumps, get_strategy, get_evs, get_trainable from PCfrSolver are used directly.

void HipPCfrSolver::calculateEvs() {
    std::lock_guard<std::mutex> cpu_tree_lock(cpu_tree_mutex_);
    this->collecting_statics = true;
    this->use_average_strategy_for_cfr = true;
    
    std::vector<std::vector<float>> reach_probs = this->getReachProbs();
    for (int player_id = 0; player_id < this->player_number; player_id++) {
        this->round_deal = std::vector<int>{-1, -1, -1, -1};
        cfr(player_id, this->tree->getRoot(), reach_probs[1 - player_id], this->iteration_number, this->initial_board_long, 0);
    }
    
    this->collecting_statics = false;
    this->use_average_strategy_for_cfr = false;
    this->statics_collected = true;
}
