//
// Created by bytedance on 7.6.21.
//

#ifndef BINDSOLVER_COMMANDLINETOOL_H
#define BINDSOLVER_COMMANDLINETOOL_H
#include <string>
#include <vector>
#include <iostream>
#include <fstream>
#include "include/runtime/PokerSolver.h"
#include "include/solver/GpuLaunchOptions.h"
#include "include/nodes/GameTreeNode.h"

using namespace std;
class CommandLineTool{
public:
    CommandLineTool(string mode,string resource_dir);
    void startWorking();
    void execFromFile(string input_file);
    void processCommand(string input);
private:
    enum Mode{
        HOLDEM,
        SHORTDECK
    };
    Mode mode;
    string resource_dir;
    PokerSolver ps;
    float oop_commit=5;
    float ip_commit=5;
    int current_round=1;
    int raise_limit=4;
    int thread_number=1;
    float small_blind=0.5;
    float big_blind=1;
    float stack=20 + 5;
    float allin_threshold = 0.67;
    string range_ip;
    string range_oop;
    string board;
    float accuracy;
    int max_iteration=5000;
    int use_isomorphism=0;
    int use_fp16=0;
    int print_interval=10;
    int dump_rounds = 1;
    SolverEngine engine;
    GpuLaunchOptions gpu_launch_options;
    // Variable per-buffer precision. gpu_precision_config_set defaults to false
    // so `set_use_fp16`-only scripts keep the legacy toggle behaviour.
    GpuPrecisionConfig gpu_precision_config = GpuPrecisionConfig::fromFp16Toggle(false);
    bool gpu_precision_config_set = false;
    shared_ptr<GameTreeBuildingSettings> gtbs;

    void printNodeIds(const shared_ptr<GameTreeNode>& node, int depth);
    void dumpNodeStrategy(const string& node_id, const string& output_file);
    void loadNodeLock(const string& node_id, const string& input_file);
    void clearNodeLock(const string& node_id);
};

#endif //BINDSOLVER_COMMANDLINETOOL_H
