#ifndef QSOLVERJOB_H
#define QSOLVERJOB_H
#include "include/tools/qdebugstream.h"
#include "stdio.h"
#include <QThread>
#include "include/tools/CommandLineTool.h"
#include <QTextEdit>
#include <QPlainTextEdit>
#include "qstextedit.h"
#include <QDebug>
#include <QSettings>
#include <QDateTime>
#include "include/globals.h"
#include "include/solver/GpuLaunchOptions.h"

class QSolverJob : public QThread
{
    Q_OBJECT
private:
    QSTextEdit * textEdit;
public:
    // Emitted (queued to the GUI thread) when a solver mission throws so
    // MainWindow can log the error, re-enable controls and warn the user.
signals:
    void solveFailed(const QString& message);
public:
    enum Mode{
        HOLDEM,
        SHORTDECK
    };
    Mode mode = Mode::HOLDEM;

    enum MissionType{
        LOADING,
        SOLVING,
        BUILDTREE,
        SAVING,
        LOAD_SOLVE
    };
    MissionType current_mission = MissionType::LOADING;
    json solve_payload;
    string solve_filepath;
    string resource_dir;
    PokerSolver ps_holdem,ps_shortdeck;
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
    int use_isomorphism=1;
    int use_halffloats=0;
    int print_interval=10;
    int dump_rounds = 2;
    shared_ptr<GameTreeBuildingSettings> gtbs;

    PokerSolver* get_solver();
    void run();
    void loading();
    void solving();
    void stop();
    void saving();
    void build_tree();
    long long estimate_tree_memory(QString range1,QString range2,QString board);
    void setContext(QSTextEdit * textEdit);
    QString savefile;
    qint64 solveStartTime = 0;
    qint64 totalSolveTimeMs = 0;
    double loaded_exploitability = -1.0;

    // Node lock persistence and state
    struct NodeLockState {
        std::vector<float> strategy;
        std::vector<bool> mask;
    };
    std::unordered_map<std::string, NodeLockState> locked_strategies;
    void storeLockedStrategy(const std::string& nodeId, const std::vector<float>& strategy, const std::vector<bool>& mask);
    void clearAllLocks();
    void reapplyLockedStrategies();

    SolverEngine engineType = SolverEngine::GPU_HIP;
    GpuLaunchOptions gpuLaunchOptions;
    // Variable per-buffer precision. gpuPrecisionConfigSet defaults to false so
    // existing callers keep the legacy use_halffloats/use_fp16 behaviour.
    GpuPrecisionConfig gpuPrecisionConfig = GpuPrecisionConfig::fromFp16Toggle(false);
    bool gpuPrecisionConfigSet = false;
    // Set to true when run() catches a solver exception (e.g. VRAM overflow)
    // so MainWindow::onSolverJobFinished() does not open a StrategyExplorer on
    // a failed/null solver.
    bool last_mission_failed = false;
};
#endif // QSOLVERJOB_H
