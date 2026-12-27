//
// SolverHttpServer.cpp
//
// Zero-dependency POSIX-socket HTTP/1.1 JSON server for the GPUPokerSolver core.
//

#include "include/server/SolverHttpServer.h"

#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <unistd.h>

#include <cerrno>
#include <chrono>
#include <cstring>
#include <sstream>

#include "include/json.hpp"
#include "include/tools/GameTreeBuildingSettings.h"
#include "include/tools/PrivateRangeConverter.h"
#include "include/tools/StreetSetting.h"
#include "include/tools/utils.h"

#ifdef USE_GPU_HIP
#include "include/solver/HipPCfrSolver.h"
#include "include/solver/HipSymbols.h"
#endif

using json = nlohmann::json;

namespace {

const char* const kCorsOrigin = "*";
const char* const kCorsMethods = "GET, POST, OPTIONS";
const char* const kCorsHeaders = "Content-Type";

const char* statusText(int status) {
    switch (status) {
        case 200: return "OK";
        case 204: return "No Content";
        case 400: return "Bad Request";
        case 404: return "Not Found";
        case 405: return "Method Not Allowed";
        case 409: return "Conflict";
        case 500: return "Internal Server Error";
        default:  return "OK";
    }
}

std::string toLower(std::string value) {
    for (char& c : value) {
        if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
    }
    return value;
}

std::string trim(const std::string& value) {
    size_t begin = 0;
    size_t end = value.size();
    while (begin < end && (value[begin] == ' ' || value[begin] == '\t' || value[begin] == '\r' || value[begin] == '\n')) ++begin;
    while (end > begin && (value[end - 1] == ' ' || value[end - 1] == '\t' || value[end - 1] == '\r' || value[end - 1] == '\n')) --end;
    return value.substr(begin, end - begin);
}

std::string join(const std::vector<std::string>& parts, const std::string& sep) {
    std::string out;
    for (size_t i = 0; i < parts.size(); ++i) {
        if (i) out += sep;
        out += parts[i];
    }
    return out;
}

std::vector<std::string> splitCommaTrim(const std::string& value) {
    std::vector<std::string> out;
    std::string current;
    for (char c : value) {
        if (c == ',') {
            out.push_back(trim(current));
            current.clear();
        } else {
            current.push_back(c);
        }
    }
    out.push_back(trim(current));
    return out;
}

std::string escapeJsonString(const std::string& value) {
    json wrapper = value;
    return wrapper.dump();
}

double bytesToGb(size_t bytes) {
    return static_cast<double>(bytes) / (1024.0 * 1024.0 * 1024.0);
}

std::string formatGb(double value) {
    std::ostringstream stream;
    stream.setf(std::ios::fixed);
    stream.precision(2);
    stream << value;
    return stream.str();
}

}  // namespace

const char* SolverHttpServer::stateName(State state) {
    switch (state) {
        case State::Idle:     return "idle";
        case State::Building: return "building";
        case State::Solving:  return "solving";
        case State::Solved:   return "solved";
        case State::Error:    return "error";
        default:              return "idle";
    }
}

SolverHttpServer::SolverHttpServer(std::string host, int port)
    : host_(std::move(host)), port_(port) {}

SolverHttpServer::~SolverHttpServer() {
    stop();
}

bool SolverHttpServer::start() {
    if (listen_fd_ >= 0) return true;

    int fd = ::socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) {
        last_error_ = std::string("socket() failed: ") + std::strerror(errno);
        return false;
    }

    int yes = 1;
    ::setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof(yes));

    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_port = htons(static_cast<uint16_t>(port_));
    if (::inet_pton(AF_INET, host_.c_str(), &addr.sin_addr) != 1) {
        addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    }

    if (::bind(fd, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) != 0) {
        last_error_ = std::string("bind() failed: ") + std::strerror(errno);
        ::close(fd);
        return false;
    }

    if (::listen(fd, 32) != 0) {
        last_error_ = std::string("listen() failed: ") + std::strerror(errno);
        ::close(fd);
        return false;
    }

    socklen_t len = sizeof(addr);
    if (::getsockname(fd, reinterpret_cast<sockaddr*>(&addr), &len) == 0) {
        bound_port_ = ntohs(addr.sin_port);
    } else {
        bound_port_ = port_;
    }

    listen_fd_ = fd;
    running_.store(true);
    return true;
}

void SolverHttpServer::stop() {
    running_.store(false);
    if (listen_fd_ >= 0) {
        ::shutdown(listen_fd_, SHUT_RDWR);
        ::close(listen_fd_);
        listen_fd_ = -1;
    }
    {
        std::lock_guard<std::mutex> guard(mutex_);
        if (solver_) {
            solver_->stop();
        }
        stopSolverThreadLocked();
    }
}

void SolverHttpServer::run() {
    while (running_.load()) {
        int fd = listen_fd_;
        if (fd < 0) break;

        sockaddr_in peer{};
        socklen_t peer_len = sizeof(peer);
        int client = ::accept(fd, reinterpret_cast<sockaddr*>(&peer), &peer_len);
        if (client < 0) {
            if (!running_.load()) break;
            if (errno == EINTR) continue;
            break;
        }

        handleClient(client);
        ::shutdown(client, SHUT_RDWR);
        ::close(client);
    }
}

bool SolverHttpServer::readRequest(int client_fd, HttpRequest& request, int& error_status,
                                   std::string& error_message) {
    error_status = 0;
    std::string buffer;
    char chunk[4096];
    size_t header_end = std::string::npos;

    // Read until the end of the header block.
    while (header_end == std::string::npos) {
        ssize_t got = ::recv(client_fd, chunk, sizeof(chunk), 0);
        if (got <= 0) {
            return false;
        }
        buffer.append(chunk, static_cast<size_t>(got));
        header_end = buffer.find("\r\n\r\n");
        if (buffer.size() > 1024 * 1024) {
            error_status = 400;
            error_message = "request headers too large";
            return false;
        }
    }

    std::string header_block = buffer.substr(0, header_end);
    std::string body = buffer.substr(header_end + 4);

    std::vector<std::string> lines;
    {
        size_t pos = 0;
        while (pos <= header_block.size()) {
            size_t next = header_block.find("\r\n", pos);
            if (next == std::string::npos) {
                lines.push_back(header_block.substr(pos));
                break;
            }
            lines.push_back(header_block.substr(pos, next - pos));
            pos = next + 2;
        }
    }

    if (lines.empty() || lines[0].empty()) {
        error_status = 400;
        error_message = "empty request line";
        return false;
    }

    std::istringstream request_line(lines[0]);
    std::string target;
    std::string version;
    if (!(request_line >> request.method >> target >> version)) {
        error_status = 400;
        error_message = "malformed request line";
        return false;
    }

    size_t query_pos = target.find('?');
    if (query_pos == std::string::npos) {
        request.path = target;
        request.query.clear();
    } else {
        request.path = target.substr(0, query_pos);
        request.query = target.substr(query_pos + 1);
    }

    request.headers.clear();
    for (size_t i = 1; i < lines.size(); ++i) {
        const std::string& line = lines[i];
        if (line.empty()) continue;
        size_t colon = line.find(':');
        if (colon == std::string::npos) continue;
        std::string key = toLower(trim(line.substr(0, colon)));
        std::string value = trim(line.substr(colon + 1));
        request.headers.emplace_back(key, value);
    }

    long long content_length = 0;
    for (const auto& header : request.headers) {
        if (header.first == "content-length") {
            try {
                content_length = std::stoll(header.second);
            } catch (...) {
                error_status = 400;
                error_message = "invalid Content-Length";
                return false;
            }
        }
    }
    if (content_length < 0) {
        error_status = 400;
        error_message = "invalid Content-Length";
        return false;
    }

    while (static_cast<long long>(body.size()) < content_length) {
        ssize_t got = ::recv(client_fd, chunk, sizeof(chunk), 0);
        if (got <= 0) {
            break;
        }
        body.append(chunk, static_cast<size_t>(got));
        if (body.size() > 64ull * 1024ull * 1024ull) {
            error_status = 400;
            error_message = "request body too large";
            return false;
        }
    }
    if (static_cast<long long>(body.size()) < content_length) {
        error_status = 400;
        error_message = "incomplete request body";
        return false;
    }

    request.body = body.substr(0, static_cast<size_t>(content_length));
    return true;
}

void SolverHttpServer::writeResponse(int client_fd, int status, const std::string& body,
                                     const std::string& content_type) {
    std::ostringstream response;
    response << "HTTP/1.1 " << status << ' ' << statusText(status) << "\r\n";
    response << "Access-Control-Allow-Origin: " << kCorsOrigin << "\r\n";
    response << "Access-Control-Allow-Methods: " << kCorsMethods << "\r\n";
    response << "Access-Control-Allow-Headers: " << kCorsHeaders << "\r\n";
    response << "Connection: close\r\n";
    if (status == 204) {
        response << "\r\n";
    } else {
        response << "Content-Type: " << content_type << "\r\n";
        response << "Content-Length: " << body.size() << "\r\n";
        response << "\r\n";
        response << body;
    }

    std::string payload = response.str();
    size_t offset = 0;
    while (offset < payload.size()) {
        ssize_t sent = ::send(client_fd, payload.data() + offset, payload.size() - offset, MSG_NOSIGNAL);
        if (sent <= 0) {
            if (sent < 0 && errno == EINTR) continue;
            break;
        }
        offset += static_cast<size_t>(sent);
    }
}

void SolverHttpServer::writeJsonError(int client_fd, int status, const std::string& message) {
    json payload;
    payload["error"] = message;
    writeResponse(client_fd, status, payload.dump());
}

void SolverHttpServer::handleClient(int client_fd) {
    HttpRequest request;
    int error_status = 0;
    std::string error_message;
    if (!readRequest(client_fd, request, error_status, error_message)) {
        if (error_status == 0) return;  // client hung up
        writeJsonError(client_fd, error_status, error_message);
        return;
    }
    routeRequest(request, client_fd);
}

void SolverHttpServer::routeRequest(const HttpRequest& request, int client_fd) {
    const std::string& method = request.method;
    const std::string& path = request.path;

    if (method == "OPTIONS") {
        writeResponse(client_fd, 204, std::string());
        return;
    }

    if (path == "/health" && method == "GET") {
        handleHealth(client_fd);
        return;
    }
    if (path == "/gpu/status" && method == "GET") {
        handleGpuStatus(client_fd);
        return;
    }
    if (path == "/tree/build") {
        if (method != "POST") {
            writeJsonError(client_fd, 405, "method not allowed");
            return;
        }
        handleTreeBuild(request, client_fd);
        return;
    }
    if (path == "/tree/estimate") {
        if (method != "POST") {
            writeJsonError(client_fd, 405, "method not allowed");
            return;
        }
        handleTreeEstimate(request, client_fd);
        return;
    }

    writeJsonError(client_fd, 404, "not found: " + path);
}

void SolverHttpServer::stopSolverThreadLocked() {
    if (solver_thread_.joinable()) {
        solver_thread_.join();
    }
}

void SolverHttpServer::setStateLocked(State state, const std::string& error) {
    state_ = state;
    if (state == State::Error) {
        last_session_error_ = error;
        last_error_ = error;
    }
}

void SolverHttpServer::handleHealth(int client_fd) {
    json payload;
    {
        std::lock_guard<std::mutex> guard(mutex_);
        payload["status"] = "ok";
        payload["mode"] = "headless";
        payload["state"] = stateName(state_);
        payload["has_tree"] = has_tree_;
        payload["has_solver"] = static_cast<bool>(solver_);
        payload["job_id"] = job_id_;
        payload["elapsed_ms"] = elapsed_ms_;
        if (!last_session_error_.empty()) {
            payload["last_error"] = last_session_error_;
        }
    }

    bool hip_enabled = false;
#ifdef USE_GPU_HIP
    hip_enabled = true;
#endif
    payload["hip_enabled"] = hip_enabled;
    payload["cpu_cores"] = static_cast<int>(std::thread::hardware_concurrency());

    long long system_ram_gb = 0;
#if defined(_SC_PHYS_PAGES) && defined(_SC_PAGESIZE)
    long long pages = ::sysconf(_SC_PHYS_PAGES);
    long long page_size = ::sysconf(_SC_PAGESIZE);
    if (pages > 0 && page_size > 0) {
        system_ram_gb = (pages * page_size) / (1024ll * 1024ll * 1024ll);
    }
#endif
    payload["system_ram_gb"] = system_ram_gb;

    writeResponse(client_fd, 200, payload.dump());
}

void SolverHttpServer::handleGpuStatus(int client_fd) {
    json payload;
    payload["hip_enabled"] = false;
    payload["devices"] = json::array();
    payload["telemetry"] = json();

#ifdef USE_GPU_HIP
    payload["hip_enabled"] = true;

    int device_count = hip_get_device_count();
    if (device_count < 0) device_count = 0;
    payload["device_count"] = device_count;

    for (int i = 0; i < device_count; ++i) {
        char name[256] = {0};
        char arch[128] = {0};
        size_t vram_bytes = 0;
        json device;
        device["device_id"] = i;
        if (hip_get_device_info(i, name, sizeof(name), arch, sizeof(arch), &vram_bytes)) {
            device["name"] = std::string(name);
            device["arch"] = std::string(arch);
            device["vram_total_gb"] = bytesToGb(vram_bytes);
        }
        size_t free_bytes = 0;
        size_t total_bytes = 0;
        if (hip_get_device_mem_info(i, &free_bytes, &total_bytes)) {
            device["vram_free_gb"] = bytesToGb(free_bytes);
            device["vram_total_gb"] = bytesToGb(total_bytes);
        }
        payload["devices"].push_back(device);
    }

    {
        std::lock_guard<std::mutex> guard(mutex_);
        if (solver_) {
            std::shared_ptr<Solver> solver = solver_->get_solver();
            if (solver) {
                GpuTelemetrySnapshot snapshot = solver->getGpuTelemetrySnapshot();
                json telemetry;
                telemetry["available"] = snapshot.available;
                telemetry["multi_gpu_requested"] = snapshot.multi_gpu_requested;
                telemetry["multi_gpu_active"] = snapshot.multi_gpu_active;
                telemetry["fallback_active"] = snapshot.fallback_active;
                telemetry["fallback_reason"] = snapshot.fallback_reason;
                telemetry["visible_device_count"] = snapshot.visible_device_count;
                telemetry["active_device_count"] = snapshot.active_device_count;
                json devices = json::array();
                for (const auto& dev : snapshot.devices) {
                    json entry;
                    entry["device_id"] = dev.device_id;
                    entry["name"] = dev.name;
                    entry["arch"] = dev.arch;
                    entry["vram_total_gb"] = dev.vram_total_gb;
                    entry["vram_used_gb"] = dev.vram_used_gb;
                    entry["vram_free_gb"] = dev.vram_free_gb;
                    entry["level_begin"] = dev.level_begin;
                    entry["level_end"] = dev.level_end;
                    entry["graph_forward_created"] = dev.graph_forward_created;
                    entry["graph_backward_created"] = dev.graph_backward_created;
                    entry["graph_created"] = dev.graph_created;
                    devices.push_back(entry);
                }
                telemetry["devices"] = devices;
                payload["telemetry"] = telemetry;
            }
        }
    }
#else
    payload["device_count"] = 0;
#endif

    writeResponse(client_fd, 200, payload.dump());
}

void SolverHttpServer::handleTreeBuild(const HttpRequest& request, int client_fd) {
    json body;
    try {
        body = request.body.empty() ? json::object() : json::parse(request.body);
    } catch (const std::exception& exc) {
        writeJsonError(client_fd, 400, std::string("invalid JSON body: ") + exc.what());
        return;
    }

    auto requireFloat = [&](const char* key, float& out) -> bool {
        if (!body.contains(key) || !body[key].is_number()) return false;
        out = body[key].get<float>();
        return true;
    };

    float pot = 0.0f;
    float effective_stack = 0.0f;
    if (!requireFloat("pot", pot) || pot <= 0.0f) {
        writeJsonError(client_fd, 400, "missing or invalid 'pot'");
        return;
    }
    if (!requireFloat("effective_stack", effective_stack) || effective_stack <= 0.0f) {
        writeJsonError(client_fd, 400, "missing or invalid 'effective_stack'");
        return;
    }

    std::string board;
    if (!body.contains("board") || !body["board"].is_string()) {
        writeJsonError(client_fd, 400, "missing or invalid 'board'");
        return;
    }
    board = body["board"].get<std::string>();
    std::vector<std::string> board_cards = splitCommaTrim(board);
    board_cards.erase(std::remove_if(board_cards.begin(), board_cards.end(),
                                     [](const std::string& card) { return card.empty(); }),
                      board_cards.end());
    if (board_cards.size() != 3 && board_cards.size() != 4 && board_cards.size() != 5) {
        writeJsonError(client_fd, 400, "'board' must contain 3, 4 or 5 cards");
        return;
    }

    std::string range_oop;
    std::string range_ip;
    if (!body.contains("range_oop") || !body["range_oop"].is_string()) {
        writeJsonError(client_fd, 400, "missing or invalid 'range_oop'");
        return;
    }
    if (!body.contains("range_ip") || !body["range_ip"].is_string()) {
        writeJsonError(client_fd, 400, "missing or invalid 'range_ip'");
        return;
    }
    range_oop = body["range_oop"].get<std::string>();
    range_ip = body["range_ip"].get<std::string>();
    if (range_oop.empty() || range_ip.empty()) {
        writeJsonError(client_fd, 400, "'range_oop' and 'range_ip' must be non-empty");
        return;
    }

    float raise_limit_value = 2.0f;
    float allin_threshold = 0.67f;
    if (body.contains("raise_limit") && body["raise_limit"].is_number()) {
        raise_limit_value = body["raise_limit"].get<float>();
    }
    if (body.contains("allin_threshold") && body["allin_threshold"].is_number()) {
        allin_threshold = body["allin_threshold"].get<float>();
    }
    int raise_limit = static_cast<int>(raise_limit_value);
    if (raise_limit < 1) raise_limit = 1;

    std::vector<float> flop_bets;
    std::vector<float> turn_bets;
    std::vector<float> river_bets;
    if (body.contains("bet_sizes") && body["bet_sizes"].is_object()) {
        const json& bets = body["bet_sizes"];
        auto readSizes = [](const json& node, std::vector<float>& out) {
            if (!node.is_array()) return;
            out.clear();
            for (const auto& entry : node) {
                if (entry.is_number()) out.push_back(entry.get<float>());
            }
        };
        if (bets.contains("flop")) readSizes(bets["flop"], flop_bets);
        if (bets.contains("turn")) readSizes(bets["turn"], turn_bets);
        if (bets.contains("river")) readSizes(bets["river"], river_bets);
    }

    int current_round = 1;
    if (board_cards.size() == 4) current_round = 2;
    else if (board_cards.size() == 5) current_round = 3;

    {
        std::lock_guard<std::mutex> guard(mutex_);
        if (state_ == State::Building || state_ == State::Solving) {
            writeJsonError(client_fd, 409, "a tree is already being built or solved");
            return;
        }
        setStateLocked(State::Building);
        job_id_ = std::to_string(std::chrono::system_clock::now().time_since_epoch().count());
        elapsed_ms_ = 0;
        last_session_error_.clear();
        if (solver_) {
            solver_->stop();
            stopSolverThreadLocked();
            solver_.reset();
        }
        has_tree_ = false;
    }

    auto started = std::chrono::steady_clock::now();
    try {
        float oop_commit = pot / 2.0f;
        float ip_commit = pot / 2.0f;
        float stack = effective_stack + pot / 2.0f;

        StreetSetting flop_ip(flop_bets, std::vector<float>{}, std::vector<float>{}, true);
        StreetSetting turn_ip(turn_bets, std::vector<float>{}, std::vector<float>{}, true);
        StreetSetting river_ip(river_bets, std::vector<float>{}, std::vector<float>{}, true);
        StreetSetting flop_oop(flop_bets, std::vector<float>{}, std::vector<float>{}, true);
        StreetSetting turn_oop(turn_bets, std::vector<float>{}, std::vector<float>{}, true);
        StreetSetting river_oop(river_bets, std::vector<float>{}, std::vector<float>{}, true);
        GameTreeBuildingSettings settings(flop_ip, turn_ip, river_ip, flop_oop, turn_oop, river_oop);

        std::string suits = "c,d,h,s";
        std::string ranks = "2,3,4,5,6,7,8,9,T,J,Q,K,A";
        std::string compairer_file = "resources/compairer/card5_dic_sorted.txt";
        std::string compairer_bin = "resources/compairer/card5_dic_zipped.bin";
        int compairer_lines = 2598961;

        std::unique_ptr<PokerSolver> fresh(new PokerSolver(ranks, suits, compairer_file, compairer_lines, compairer_bin));
        fresh->build_game_tree(oop_commit, ip_commit, current_round, raise_limit, 0.5f, 1.0f,
                               stack, settings, allin_threshold);

        std::vector<int> initial_board;
        for (const auto& card : board_cards) {
            initial_board.push_back(Card::strCard2int(card));
        }
        std::vector<PrivateCards> oop_cards = PrivateRangeConverter::rangeStr2Cards(range_oop, initial_board);
        std::vector<PrivateCards> ip_cards = PrivateRangeConverter::rangeStr2Cards(range_ip, initial_board);

        json response;
        {
            std::lock_guard<std::mutex> guard(mutex_);
            solver_ = std::move(fresh);
            has_tree_ = true;
            tree_board_ = board;
            tree_range_oop_ = range_oop;
            tree_range_ip_ = range_ip;
            tree_round_ = current_round;
            auto finished = std::chrono::steady_clock::now();
            elapsed_ms_ = std::chrono::duration_cast<std::chrono::milliseconds>(finished - started).count();
            setStateLocked(State::Idle);

            response["status"] = "ok";
            response["job_id"] = job_id_;
            response["board"] = board;
            response["round"] = current_round;
            response["range_oop_combos"] = static_cast<int>(oop_cards.size());
            response["range_ip_combos"] = static_cast<int>(ip_cards.size());
            response["has_tree"] = has_tree_;
            response["elapsed_ms"] = elapsed_ms_;
            auto tree = solver_->get_game_tree();
            if (tree && tree->getRoot()) {
                response["root_node_id"] = tree->getRoot()->getNodeId();
            }
        }
        writeResponse(client_fd, 200, response.dump());
    } catch (const std::exception& exc) {
        std::lock_guard<std::mutex> guard(mutex_);
        auto finished = std::chrono::steady_clock::now();
        elapsed_ms_ = std::chrono::duration_cast<std::chrono::milliseconds>(finished - started).count();
        setStateLocked(State::Error, exc.what());
        writeJsonError(client_fd, 500, std::string("tree build failed: ") + exc.what());
    }
}

void SolverHttpServer::handleTreeEstimate(const HttpRequest& request, int client_fd) {
    json body;
    try {
        body = request.body.empty() ? json::object() : json::parse(request.body);
    } catch (const std::exception& exc) {
        writeJsonError(client_fd, 400, std::string("invalid JSON body: ") + exc.what());
        return;
    }

    std::string engine = "cpu_pcfr";
    if (body.contains("engine") && body["engine"].is_string()) {
        engine = toLower(body["engine"].get<std::string>());
    }

    std::string board;
    std::string range_oop;
    std::string range_ip;
    int current_round = 0;
    std::shared_ptr<GameTree> tree;

    {
        std::lock_guard<std::mutex> guard(mutex_);
        if (solver_ && has_tree_) {
            tree = solver_->get_game_tree();
            board = tree_board_;
            range_oop = tree_range_oop_;
            range_ip = tree_range_ip_;
            current_round = tree_round_;
        }
    }

    if (body.contains("board") && body["board"].is_string()) {
        board = body["board"].get<std::string>();
    }
    if (body.contains("range_oop") && body["range_oop"].is_string()) {
        range_oop = body["range_oop"].get<std::string>();
    }
    if (body.contains("range_ip") && body["range_ip"].is_string()) {
        range_ip = body["range_ip"].get<std::string>();
    }

    if (!tree) {
        writeJsonError(client_fd, 409, "no tree built yet; call /tree/build first or pass a built tree");
        return;
    }
    if (board.empty() || range_oop.empty() || range_ip.empty()) {
        writeJsonError(client_fd, 400, "missing 'board'/'range_oop'/'range_ip' for estimate");
        return;
    }

    std::vector<std::string> board_cards = splitCommaTrim(board);
    board_cards.erase(std::remove_if(board_cards.begin(), board_cards.end(),
                                     [](const std::string& card) { return card.empty(); }),
                      board_cards.end());
    if (current_round == 0) {
        if (board_cards.size() == 3) current_round = 1;
        else if (board_cards.size() == 4) current_round = 2;
        else if (board_cards.size() == 5) current_round = 3;
    }

    std::vector<int> initial_board;
    try {
        for (const auto& card : board_cards) {
            initial_board.push_back(Card::strCard2int(card));
        }
    } catch (const std::exception& exc) {
        writeJsonError(client_fd, 400, std::string("invalid board: ") + exc.what());
        return;
    }

    long long system_ram_gb = 0;
#if defined(_SC_PHYS_PAGES) && defined(_SC_PAGESIZE)
    long long pages = ::sysconf(_SC_PHYS_PAGES);
    long long page_size = ::sysconf(_SC_PAGESIZE);
    if (pages > 0 && page_size > 0) {
        system_ram_gb = (pages * page_size) / (1024ll * 1024ll * 1024ll);
    }
#endif

    if (engine == "gpu_hip") {
#ifdef USE_GPU_HIP
        std::string precision_name = "fp32";
        if (body.contains("precision") && body["precision"].is_string()) {
            precision_name = toLower(body["precision"].get<std::string>());
        }
        GpuPrecisionPreset preset = GpuPrecisionPreset::FP32;
        if (!gpuParsePrecisionPreset(precision_name, &preset)) {
            writeJsonError(client_fd, 400, "unknown precision: " + precision_name);
            return;
        }
        GpuPrecisionConfig precision = GpuPrecisionConfig::fromPreset(preset);

        int gpu_count = 1;
        if (body.contains("gpu_count") && body["gpu_count"].is_number()) {
            gpu_count = body["gpu_count"].get<int>();
        }
        if (gpu_count < 1) gpu_count = 1;

        int available = hip_get_device_count();
        if (available < 0) available = 0;
        int active_devices = std::min(gpu_count, available > 0 ? available : 1);

        std::vector<size_t> free_bytes;
        for (int i = 0; i < active_devices; ++i) {
            size_t device_free = 0;
            size_t device_total = 0;
            if (hip_get_device_mem_info(i, &device_free, &device_total)) {
                free_bytes.push_back(device_free);
            }
        }

        std::vector<PrivateCards> oop_cards = PrivateRangeConverter::rangeStr2Cards(range_oop, initial_board);
        std::vector<PrivateCards> ip_cards = PrivateRangeConverter::rangeStr2Cards(range_ip, initial_board);
        int deck_size = static_cast<int>(solver_->get_deck()->getCards().size());
        int board_size = static_cast<int>(initial_board.size());

        HipPCfrSolver::GpuVramEstimate estimate = HipPCfrSolver::estimateGpuVramForTree(
            tree, static_cast<int>(oop_cards.size()), static_cast<int>(ip_cards.size()),
            deck_size, board_size, precision, active_devices, free_bytes);

        json response;
        response["engine"] = "gpu_hip";
        response["precision"] = gpuPrecisionPresetName(preset);
        response["gpu_count"] = active_devices;
        response["total_gb"] = bytesToGb(estimate.total_bytes);
        response["per_device_gb"] = bytesToGb(estimate.per_device_bytes.empty()
                                                   ? estimate.total_bytes
                                                   : estimate.per_device_bytes.front());
        json devices = json::array();
        for (size_t i = 0; i < estimate.per_device_bytes.size(); ++i) {
            json entry;
            entry["device_id"] = static_cast<int>(i);
            entry["slice_gb"] = bytesToGb(estimate.per_device_bytes[i]);
            if (i < free_bytes.size()) {
                entry["free_gb"] = bytesToGb(free_bytes[i]);
                entry["fits"] = estimate.per_device_bytes[i] <= free_bytes[i];
            }
            devices.push_back(entry);
        }
        response["devices"] = devices;

        bool fits = true;
        for (size_t i = 0; i < estimate.per_device_bytes.size() && i < free_bytes.size(); ++i) {
            if (estimate.per_device_bytes[i] > free_bytes[i]) {
                fits = false;
                break;
            }
        }
        if (free_bytes.empty()) fits = false;
        response["fits"] = fits;
        response["system_ram_gb"] = system_ram_gb;
        json alternatives = json::array();
        if (!fits) {
            alternatives.push_back("lower precision (fp16/bf16/mixed_fp8)");
            alternatives.push_back("reduce bet sizes / raise limit");
            if (active_devices > 1) alternatives.push_back("use more devices");
        }
        response["alternatives"] = alternatives;

        writeResponse(client_fd, 200, response.dump());
#else
        writeJsonError(client_fd, 400, "server built without USE_GPU_HIP; gpu_hip engine unavailable");
#endif
        return;
    }

    if (engine == "cpu_pcfr") {
        std::vector<PrivateCards> oop_cards = PrivateRangeConverter::rangeStr2Cards(range_oop, initial_board);
        std::vector<PrivateCards> ip_cards = PrivateRangeConverter::rangeStr2Cards(range_ip, initial_board);
        int deck_size = static_cast<int>(solver_->get_deck()->getCards().size());
        int board_size = static_cast<int>(initial_board.size());
        long long bytes = tree->estimate_tree_memory(deck_size - board_size,
                                                     static_cast<int>(oop_cards.size()),
                                                     static_cast<int>(ip_cards.size()));
        double cpu_gb = bytesToGb(static_cast<size_t>(bytes < 0 ? 0 : bytes));

        json response;
        response["engine"] = "cpu_pcfr";
        response["cpu_gb"] = cpu_gb;
        response["system_ram_gb"] = system_ram_gb;
        response["fits"] = system_ram_gb <= 0 || cpu_gb <= static_cast<double>(system_ram_gb);
        writeResponse(client_fd, 200, response.dump());
        return;
    }

    writeJsonError(client_fd, 400, "unknown engine: " + engine);
}
