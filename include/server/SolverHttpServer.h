//
// SolverHttpServer.h
//
// Zero-dependency POSIX-socket HTTP/1.1 JSON server exposing the
// GPUPokerSolver core (tree building, VRAM estimation, health/GPU status).
//
// This server is intentionally header-light: it speaks plain HTTP/1.1 over a
// blocking POSIX TCP socket, parses a single request per connection, answers
// with `Connection: close`, and serialises all JSON through nlohmann::json
// (already vendored at include/json.hpp). No Qt event loop, no external HTTP
// framework.
//

#ifndef GPUPOKERSOLVER_SOLVERHTTPSERVER_H
#define GPUPOKERSOLVER_SOLVERHTTPSERVER_H

#include <atomic>
#include <chrono>
#include <cstdint>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>

#include "include/runtime/PokerSolver.h"

class SolverHttpServer {
public:
    // Session state machine. Guarded by `mutex_`.
    enum class State {
        Idle = 0,
        Building = 1,
        Solving = 2,
        Solved = 3,
        Error = 4
    };

    static const char* stateName(State state);

    // `host` is an interface address ("127.0.0.1" by default); `port` 0 asks
    // the kernel for an ephemeral port (query it via boundPort()).
    SolverHttpServer(std::string host, int port,
                     std::string mode = "holdem",
                     std::string resource_dir = "./resources");
    ~SolverHttpServer();

    SolverHttpServer(const SolverHttpServer&) = delete;
    SolverHttpServer& operator=(const SolverHttpServer&) = delete;

    // Bind + listen. Returns false and fills lastError() on failure.
    bool start();

    // Signal the accept loop to exit, join it and any running solver thread,
    // and release the listening socket. Safe to call multiple times.
    void stop();

    // Blocking accept loop; runs until stop() is requested. Call after start()
    // from a dedicated thread or the process main thread.
    void run();

    // Async-signal-safe stop request: only flips an atomic flag so it can be
    // called from a POSIX signal handler. The accept loop polls with a short
    // timeout and returns; call stop() afterwards for full cleanup.
    void requestStop() { stop_requested_.store(true); }

    int boundPort() const { return bound_port_; }
    const std::string& lastError() const { return last_error_; }

    // Appends one line to the shared, process-wide solver log ring buffer.
    // Called by the Qt message handler installed in server mode. Never throws.
    static void appendLogLine(const char* level, const char* text);

private:
    // ---- HTTP plumbing -----------------------------------------------------
    struct HttpRequest {
        std::string method;
        std::string path;
        std::string query;
        std::string body;
        std::vector<std::pair<std::string, std::string>> headers;
    };

    // Reads one HTTP/1.1 request off `client_fd`. Returns false if the socket
    // was closed before a full request could be parsed; fills `error_status`
    // (400) and `error_message` on malformed input.
    bool readRequest(int client_fd, HttpRequest& request, int& error_status,
                     std::string& error_message);

    // Writes a full response (status line + headers + body) to `client_fd`.
    void writeResponse(int client_fd, int status, const std::string& body,
                       const std::string& content_type = "application/json");

    // Serialises `{ "error": message }` and writes it with `status`.
    void writeJsonError(int client_fd, int status, const std::string& message);

    // ---- Routing -----------------------------------------------------------
    void handleClient(int client_fd);
    void routeRequest(const HttpRequest& request, int client_fd);

    void handleHealth(int client_fd);
    void handleGpuStatus(int client_fd);
    void handleTreeBuild(const HttpRequest& request, int client_fd);
    void handleTreeEstimate(const HttpRequest& request, int client_fd);
    void handleTreeStructure(int client_fd);
    void handleSolveStart(const HttpRequest& request, int client_fd);
    void handleSolveStatus(int client_fd);
    void handleSolveStop(int client_fd);
    void handleSolveNode(const HttpRequest& request, int client_fd);
    void handleSolveLock(const HttpRequest& request, int client_fd);
    void handleSolveLogs(const HttpRequest& request, int client_fd);
    void handleSolveLogsClear(int client_fd);
    void handleSolveExport(int client_fd);
    void handleSolveImport(const HttpRequest& request, int client_fd);

    // Applies stored node locks to the freshly built solver. Called on the
    // solver worker thread before train(). Never touches solver_ directly.
    void reapplyLockedStrategies(PokerSolver& ps, int use_halffloats);

    // ---- Session lifecycle -------------------------------------------------
    void stopSolverThreadLocked();
    void setStateLocked(State state, const std::string& error = std::string());

    // ---- Members -----------------------------------------------------------
    std::string host_;
    int port_;
    int bound_port_ = -1;
    int listen_fd_ = -1;
    std::string mode_;
    std::string resource_dir_;
    std::atomic<bool> running_{false};
    std::atomic<bool> stop_requested_{false};
    std::string last_error_;

    // Session state (all guarded by mutex_).
    mutable std::mutex mutex_;
    State state_ = State::Idle;
    std::string job_id_;
    std::string last_session_error_;
    long long elapsed_ms_ = 0;
    std::chrono::steady_clock::time_point solve_started_at_{};

    // Last built tree metadata, retained for /tree/estimate reuse.
    bool has_tree_ = false;
    std::string tree_board_;
    std::string tree_range_oop_;
    std::string tree_range_ip_;
    int tree_round_ = 0;
    // Raw JSON body of the last successful /tree/build request.
    std::string tree_config_json_;

    // Owned solver session. Recreated on every successful /tree/build.
    std::unique_ptr<PokerSolver> solver_;
    std::thread solver_thread_;

    // Node locks keyed by "<node_id>#<deal_index>", applied before train().
    struct NodeLockState {
        std::vector<float> strategy;
        std::vector<bool> mask;
    };
    std::unordered_map<std::string, NodeLockState> locked_strategies_;
    int solve_halffloats_ = 0;
    int last_max_iterations_ = 0;
};

#endif  // GPUPOKERSOLVER_SOLVERHTTPSERVER_H
