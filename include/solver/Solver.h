//
// Created by Xuefeng Huang on 2020/1/31.
//

#ifndef TEXASSOLVER_SOLVER_H
#define TEXASSOLVER_SOLVER_H


#include <include/GameTree.h>

#include <mutex>
#include <string>
#include <vector>

// M3: plain-C++ (no Qt/HIP types) read-only GPU telemetry structs.
struct GpuDeviceTelemetry {
    int device_id = -1;
    std::string name;
    std::string arch;
    double vram_total_gb = 0;
    double vram_used_gb = -1;
    double vram_free_gb = -1;
    int level_begin = 0;
    int level_end = 0;
    bool graph_forward_created = false;
    bool graph_backward_created = false;
    bool graph_created = false;
};

struct GpuTelemetrySnapshot {
    bool available = false;
    bool multi_gpu_requested = false;
    bool multi_gpu_active = false;
    bool fallback_active = false;
    std::string fallback_reason;
    int visible_device_count = 0;
    int active_device_count = 0;
    std::vector<GpuDeviceTelemetry> devices;
};

class Solver {
public:
    enum MonteCarolAlg {
        NONE,
        PUBLIC
    };
    Solver();
    Solver(shared_ptr<GameTree> tree);
    shared_ptr<GameTree> getTree();
    virtual void train() = 0;
    virtual void stop() = 0;
    virtual json dumps(bool with_status,int depth) = 0;
    virtual vector<vector<vector<float>>> get_strategy(const shared_ptr<ActionNode>& node,vector<Card> cards) = 0;
    virtual vector<vector<vector<float>>> get_evs(const shared_ptr<ActionNode>& node,vector<Card> cards) = 0;
    virtual shared_ptr<Trainable> get_trainable(const shared_ptr<ActionNode>& node,vector<Card> chance_cards) = 0;
    
    virtual json dumps_strategy() { return json(); }
    virtual void loads_strategy_and_evs(const shared_ptr<GameTreeNode>& node, const json& data) {}

    // M3: read-only GPU telemetry; default for non-HIP/CPU solvers.
    virtual GpuTelemetrySnapshot getGpuTelemetrySnapshot() const { return GpuTelemetrySnapshot(); }

    virtual bool save_solve_to_file(const string& filepath, const string& config_str, const string& metadata_json_str) { return false; }
    virtual bool load_solve_from_file(const string& filepath) { return false; }
    static bool read_config_from_file(const string& filepath, string& config_str, string& metadata_str);

    shared_ptr<GameTree> tree;
    float last_exploitability = -1.0f;
    int last_iteration = -1;

    // Guards concurrent reads/writes of the CPU tree (strategies/EVs) while a
    // solve is running (live node browsing from HTTP threads).
    mutable std::mutex cpu_tree_mutex_;
};


#endif //TEXASSOLVER_SOLVER_H
