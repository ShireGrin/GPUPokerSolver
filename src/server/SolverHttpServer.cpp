//
// SolverHttpServer.cpp
//
// Zero-dependency POSIX-socket HTTP/1.1 JSON server for the GPUPokerSolver core.
//

#include "include/server/SolverHttpServer.h"

#include <arpa/inet.h>
#include <netinet/in.h>
#include <poll.h>
#include <sys/socket.h>
#include <unistd.h>

#include <algorithm>
#include <cerrno>
#include <chrono>
#include <cstring>
#include <deque>
#include <fstream>
#include <mutex>
#include <random>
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
        case 202: return "Accepted";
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

std::string urlDecode(const std::string& value) {
    std::string out;
    out.reserve(value.size());
    auto hexVal = [](char c) -> int {
        if (c >= '0' && c <= '9') return c - '0';
        if (c >= 'a' && c <= 'f') return c - 'a' + 10;
        if (c >= 'A' && c <= 'F') return c - 'A' + 10;
        return -1;
    };
    for (size_t i = 0; i < value.size(); ++i) {
        char c = value[i];
        if (c == '+') {
            out.push_back(' ');
        } else if (c == '%' && i + 2 < value.size()) {
            int hi = hexVal(value[i + 1]);
            int lo = hexVal(value[i + 2]);
            if (hi >= 0 && lo >= 0) {
                out.push_back(static_cast<char>((hi << 4) | lo));
                i += 2;
            } else {
                out.push_back(c);
            }
        } else {
            out.push_back(c);
        }
    }
    return out;
}

std::vector<std::pair<std::string, std::string>> parseQueryString(const std::string& query) {
    std::vector<std::pair<std::string, std::string>> params;
    size_t pos = 0;
    while (pos <= query.size()) {
        size_t amp = query.find('&', pos);
        std::string pair = (amp == std::string::npos) ? query.substr(pos) : query.substr(pos, amp - pos);
        if (!pair.empty()) {
            size_t eq = pair.find('=');
            std::string key = (eq == std::string::npos) ? pair : pair.substr(0, eq);
            std::string value = (eq == std::string::npos) ? std::string() : pair.substr(eq + 1);
            params.emplace_back(urlDecode(key), urlDecode(value));
        }
        if (amp == std::string::npos) break;
        pos = amp + 1;
    }
    return params;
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

namespace {

const char kBase64Alphabet[] =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

std::string base64Encode(const std::string& input) {
    std::string output;
    output.reserve(((input.size() + 2) / 3) * 4);
    size_t i = 0;
    while (i + 3 <= input.size()) {
        unsigned int chunk = (static_cast<unsigned char>(input[i]) << 16) |
                             (static_cast<unsigned char>(input[i + 1]) << 8) |
                             static_cast<unsigned char>(input[i + 2]);
        output.push_back(kBase64Alphabet[(chunk >> 18) & 0x3F]);
        output.push_back(kBase64Alphabet[(chunk >> 12) & 0x3F]);
        output.push_back(kBase64Alphabet[(chunk >> 6) & 0x3F]);
        output.push_back(kBase64Alphabet[chunk & 0x3F]);
        i += 3;
    }
    size_t remaining = input.size() - i;
    if (remaining == 1) {
        unsigned int chunk = static_cast<unsigned char>(input[i]) << 16;
        output.push_back(kBase64Alphabet[(chunk >> 18) & 0x3F]);
        output.push_back(kBase64Alphabet[(chunk >> 12) & 0x3F]);
        output.push_back('=');
        output.push_back('=');
    } else if (remaining == 2) {
        unsigned int chunk = (static_cast<unsigned char>(input[i]) << 16) |
                             (static_cast<unsigned char>(input[i + 1]) << 8);
        output.push_back(kBase64Alphabet[(chunk >> 18) & 0x3F]);
        output.push_back(kBase64Alphabet[(chunk >> 12) & 0x3F]);
        output.push_back(kBase64Alphabet[(chunk >> 6) & 0x3F]);
        output.push_back('=');
    }
    return output;
}

bool base64Decode(const std::string& input, std::string& output) {
    int decode_table[256];
    for (int i = 0; i < 256; ++i) decode_table[i] = -1;
    for (int i = 0; i < 64; ++i) {
        decode_table[static_cast<unsigned char>(kBase64Alphabet[i])] = i;
    }
    output.clear();
    output.reserve((input.size() / 4) * 3);
    unsigned int accumulator = 0;
    int bits = 0;
    for (unsigned char c : input) {
        if (c == ' ' || c == '\n' || c == '\r' || c == '\t') continue;
        if (c == '=') break;
        int value = decode_table[c];
        if (value < 0) return false;
        accumulator = (accumulator << 6) | static_cast<unsigned int>(value);
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            output.push_back(static_cast<char>((accumulator >> bits) & 0xFF));
        }
    }
    return true;
}

constexpr size_t kLogRingCapacity = 500;

struct LogEntry {
    uint64_t seq = 0;
    std::string level;
    std::string text;
};

struct LogRing {
    std::mutex mutex;
    std::deque<LogEntry> entries;
    uint64_t next_seq = 1;
};

LogRing& logRing() {
    static LogRing ring;
    return ring;
}

void appendLogEntryLocked(const char* level, const std::string& text) {
    LogRing& ring = logRing();
    LogEntry entry;
    entry.seq = ring.next_seq++;
    entry.level = level ? level : "info";
    entry.text = text;
    ring.entries.push_back(std::move(entry));
    while (ring.entries.size() > kLogRingCapacity) {
        ring.entries.pop_front();
    }
}

std::string makeTempPath(const std::string& extension) {
    std::random_device rd;
    std::ostringstream stream;
    stream << "gpusolver_" << ::getpid() << '_' << rd() << '_' << extension;
    return "/tmp/" + stream.str();
}

}  // namespace

void SolverHttpServer::appendLogLine(const char* level, const char* text) {
    LogRing& ring = logRing();
    std::lock_guard<std::mutex> guard(ring.mutex);
    appendLogEntryLocked(level, text ? text : "");
}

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

SolverHttpServer::SolverHttpServer(std::string host, int port,
                                 std::string mode,
                                 std::string resource_dir)
    : host_(std::move(host)), port_(port),
      mode_(std::move(mode)), resource_dir_(std::move(resource_dir)) {}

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
    while (running_.load() && !stop_requested_.load()) {
        int fd = listen_fd_;
        if (fd < 0) break;

        // Poll with a short timeout so signal-driven requestStop() returns
        // promptly without calling stop() from a signal handler.
        pollfd pfd{};
        pfd.fd = fd;
        pfd.events = POLLIN;
        int ready = ::poll(&pfd, 1, 200);
        if (ready < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (ready == 0) continue;
        if (!running_.load() || stop_requested_.load()) break;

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
        if (body.size() > 128ull * 1024ull * 1024ull) {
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
    if (path == "/tree/structure" && method == "GET") {
        handleTreeStructure(client_fd);
        return;
    }
    if (path == "/solve/start") {
        if (method != "POST") {
            writeJsonError(client_fd, 405, "method not allowed");
            return;
        }
        handleSolveStart(request, client_fd);
        return;
    }
    if (path == "/solve/status" && method == "GET") {
        handleSolveStatus(client_fd);
        return;
    }
    if (path == "/solve/stop") {
        if (method != "POST") {
            writeJsonError(client_fd, 405, "method not allowed");
            return;
        }
        handleSolveStop(client_fd);
        return;
    }
    if (path == "/solve/node" && method == "GET") {
        handleSolveNode(request, client_fd);
        return;
    }
    if (path == "/solve/lock") {
        if (method != "POST") {
            writeJsonError(client_fd, 405, "method not allowed");
            return;
        }
        handleSolveLock(request, client_fd);
        return;
    }
    if (path == "/solve/logs" && method == "GET") {
        handleSolveLogs(request, client_fd);
        return;
    }
    if (path == "/solve/logs/clear") {
        if (method != "POST") {
            writeJsonError(client_fd, 405, "method not allowed");
            return;
        }
        handleSolveLogsClear(client_fd);
        return;
    }
    if (path == "/solve/export") {
        if (method != "POST") {
            writeJsonError(client_fd, 405, "method not allowed");
            return;
        }
        handleSolveExport(client_fd);
        return;
    }
    if (path == "/solve/import") {
        if (method != "POST") {
            writeJsonError(client_fd, 405, "method not allowed");
            return;
        }
        handleSolveImport(request, client_fd);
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
        payload["elapsed_ms"] = (state_ == State::Solving)
            ? std::chrono::duration_cast<std::chrono::milliseconds>(
                  std::chrono::steady_clock::now() - solve_started_at_).count()
            : elapsed_ms_;
        if (has_tree_) {
            payload["board"] = tree_board_;
            payload["round"] = tree_round_;
        }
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
            device["vram_used_gb"] = bytesToGb(total_bytes >= free_bytes ? (total_bytes - free_bytes) : 0);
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

    const std::string tree_config_json = request.body.empty() ? body.dump() : request.body;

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

    auto readSizes = [](const json& node, std::vector<float>& out) {
        if (!node.is_array()) return;
        out.clear();
        for (const auto& entry : node) {
            if (entry.is_number()) out.push_back(entry.get<float>());
        }
    };
    // Flat shorthand defaults; each player gets its own copy so `ip` never
    // overwrites `oop` (or vice versa).
    std::vector<float> base_flop_bets{50.0f};
    std::vector<float> base_turn_bets{50.0f};
    std::vector<float> base_river_bets{50.0f};
    bool base_allin = true;
    if (body.contains("bet_sizes") && body["bet_sizes"].is_object()) {
        const json& bets = body["bet_sizes"];
        if (bets.contains("flop")) readSizes(bets["flop"], base_flop_bets);
        if (bets.contains("turn")) readSizes(bets["turn"], base_turn_bets);
        if (bets.contains("river")) readSizes(bets["river"], base_river_bets);
        if (bets.contains("allin") && bets["allin"].is_boolean()) {
            base_allin = bets["allin"].get<bool>();
        }
    }

    auto readPlayerStreet = [&](const json& player, const char* street,
                                std::vector<float>& bets,
                                std::vector<float>& raises,
                                std::vector<float>& donks,
                                bool& allin) {
        if (!player.is_object() || !player.contains(street) || !player[street].is_object()) return;
        const json& node = player[street];
        if (node.contains("bet")) readSizes(node["bet"], bets);
        if (node.contains("raise")) readSizes(node["raise"], raises);
        if (node.contains("donk")) readSizes(node["donk"], donks);
        if (node.contains("allin") && node["allin"].is_boolean()) allin = node["allin"].get<bool>();
    };

    // Per-player, per-street settings initialized from the flat shorthand.
    std::vector<float> oop_flop_bets = base_flop_bets;
    std::vector<float> oop_turn_bets = base_turn_bets;
    std::vector<float> oop_river_bets = base_river_bets;
    std::vector<float> oop_flop_raises{60.0f};
    std::vector<float> oop_turn_raises{60.0f};
    std::vector<float> oop_river_raises{60.0f};
    std::vector<float> oop_flop_donks;
    std::vector<float> oop_turn_donks;
    std::vector<float> oop_river_donks;
    bool oop_flop_allin = base_allin;
    bool oop_turn_allin = base_allin;
    bool oop_river_allin = base_allin;

    std::vector<float> ip_flop_bets = base_flop_bets;
    std::vector<float> ip_turn_bets = base_turn_bets;
    std::vector<float> ip_river_bets = base_river_bets;
    std::vector<float> ip_flop_raises{60.0f};
    std::vector<float> ip_turn_raises{60.0f};
    std::vector<float> ip_river_raises{60.0f};
    std::vector<float> ip_flop_donks;
    std::vector<float> ip_turn_donks;
    std::vector<float> ip_river_donks;
    bool ip_flop_allin = base_allin;
    bool ip_turn_allin = base_allin;
    bool ip_river_allin = base_allin;

    if (body.contains("oop") && body["oop"].is_object()) {
        const json& oop = body["oop"];
        readPlayerStreet(oop, "flop", oop_flop_bets, oop_flop_raises, oop_flop_donks, oop_flop_allin);
        readPlayerStreet(oop, "turn", oop_turn_bets, oop_turn_raises, oop_turn_donks, oop_turn_allin);
        readPlayerStreet(oop, "river", oop_river_bets, oop_river_raises, oop_river_donks, oop_river_allin);
    }
    if (body.contains("ip") && body["ip"].is_object()) {
        const json& ip = body["ip"];
        readPlayerStreet(ip, "flop", ip_flop_bets, ip_flop_raises, ip_flop_donks, ip_flop_allin);
        readPlayerStreet(ip, "turn", ip_turn_bets, ip_turn_raises, ip_turn_donks, ip_turn_allin);
        readPlayerStreet(ip, "river", ip_river_bets, ip_river_raises, ip_river_donks, ip_river_allin);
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
        locked_strategies_.clear();
    }

    auto started = std::chrono::steady_clock::now();
    try {
        float oop_commit = pot / 2.0f;
        float ip_commit = pot / 2.0f;
        float stack = effective_stack + pot / 2.0f;

        StreetSetting flop_ip(ip_flop_bets, ip_flop_raises, std::vector<float>{}, ip_flop_allin);
        StreetSetting turn_ip(ip_turn_bets, ip_turn_raises, std::vector<float>{}, ip_turn_allin);
        StreetSetting river_ip(ip_river_bets, ip_river_raises, std::vector<float>{}, ip_river_allin);
        StreetSetting flop_oop(oop_flop_bets, oop_flop_raises, oop_flop_donks, oop_flop_allin);
        StreetSetting turn_oop(oop_turn_bets, oop_turn_raises, oop_turn_donks, oop_turn_allin);
        StreetSetting river_oop(oop_river_bets, oop_river_raises, oop_river_donks, oop_river_allin);
        GameTreeBuildingSettings settings(flop_ip, turn_ip, river_ip, flop_oop, turn_oop, river_oop);

        std::string suits = "c,d,h,s";
        std::string ranks = "2,3,4,5,6,7,8,9,T,J,Q,K,A";
        int compairer_lines = 2598961;
        std::string base_dir = resource_dir_.empty() ? "./resources" : resource_dir_;
        while (base_dir.size() > 1 && base_dir.back() == '/') base_dir.pop_back();
        const std::string probe_rel = (toLower(mode_) == "shortdeck" || toLower(mode_) == "short_deck")
            ? "/compairer/card5_dic_zipped_shortdeck.bin"
            : "/compairer/card5_dic_zipped.bin";
        if (::access((base_dir + probe_rel).c_str(), R_OK) != 0) {
            const char* fallbacks[] = {"./src/resources", "../src/resources", "./resources"};
            for (const char* cand : fallbacks) {
                if (::access((std::string(cand) + probe_rel).c_str(), R_OK) == 0) {
                    base_dir = cand;
                    break;
                }
            }
        }
        std::string compairer_file = base_dir + "/compairer/card5_dic_sorted.txt";
        std::string compairer_bin = base_dir + "/compairer/card5_dic_zipped.bin";
        if (toLower(mode_) == "shortdeck" || toLower(mode_) == "short_deck") {
            suits = "c,d,h,s";
            ranks = "6,7,8,9,T,J,Q,K,A";
            compairer_lines = 376992;
            compairer_file = base_dir + "/compairer/card5_dic_sorted_shortdeck.txt";
            compairer_bin = base_dir + "/compairer/card5_dic_zipped_shortdeck.bin";
        }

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
            tree_config_json_ = tree_config_json;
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

namespace {

json serializeTreeNode(const std::shared_ptr<GameTreeNode>& node) {
    json out;
    if (!node) return out;
    out["node_id"] = node->getNodeId();
    out["round"] = GameTreeNode::gameRound2int(node->getRound());
    out["pot"] = node->getPot();

    GameTreeNode::GameTreeNodeType type = node->getType();
    if (type == GameTreeNode::GameTreeNodeType::ACTION) {
        out["type"] = "action";
        std::shared_ptr<ActionNode> action_node = std::static_pointer_cast<ActionNode>(node);
        out["player"] = action_node->getPlayer();
        auto& actions = action_node->getActions();
        auto& children = action_node->getChildrens();
        json actions_json = json::array();
        for (size_t i = 0; i < actions.size(); ++i) {
            json action;
            action["action"] = actions[i].pokerActionToString(actions[i].getAction());
            action["amount"] = actions[i].getAmount();
            if (i < children.size() && children[i]) {
                action["child"] = serializeTreeNode(children[i]);
            }
            actions_json.push_back(action);
        }
        out["actions"] = actions_json;
    } else if (type == GameTreeNode::GameTreeNodeType::CHANCE) {
        out["type"] = "chance";
        std::shared_ptr<ChanceNode> chance_node = std::static_pointer_cast<ChanceNode>(node);
        auto child = chance_node->getChildren();
        if (child) {
            out["child"] = serializeTreeNode(child);
        }
    } else if (type == GameTreeNode::GameTreeNodeType::SHOWDOWN) {
        out["type"] = "showdown";
    } else {
        out["type"] = "terminal";
    }
    return out;
}

}  // namespace

void SolverHttpServer::handleTreeStructure(int client_fd) {
    std::shared_ptr<GameTree> tree;
    std::string board;
    int round = 0;
    {
        std::lock_guard<std::mutex> guard(mutex_);
        if (!solver_ || !has_tree_) {
            writeJsonError(client_fd, 409, "no tree built yet; call /tree/build first");
            return;
        }
        tree = solver_->get_game_tree();
        board = tree_board_;
        round = tree_round_;
    }

    if (!tree || !tree->getRoot()) {
        writeJsonError(client_fd, 409, "no tree built yet; call /tree/build first");
        return;
    }

    json response;
    response["board"] = board;
    response["round"] = round;
    response["root"] = serializeTreeNode(tree->getRoot());
    writeResponse(client_fd, 200, response.dump());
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
                size_t free_cap = static_cast<size_t>(static_cast<double>(free_bytes[i]) * 0.95);
                entry["fits"] = estimate.per_device_bytes[i] <= free_cap;
            }
            devices.push_back(entry);
        }
        response["devices"] = devices;

        bool fits = true;
        for (size_t i = 0; i < estimate.per_device_bytes.size() && i < free_bytes.size(); ++i) {
            size_t free_cap = static_cast<size_t>(static_cast<double>(free_bytes[i]) * 0.95);
            if (estimate.per_device_bytes[i] > free_cap) {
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
        float element_count = tree->estimate_tree_memory(deck_size - board_size,
                                                         static_cast<int>(oop_cards.size()),
                                                         static_cast<int>(ip_cards.size()));
        int cpu_halffloats = 0;
        if (body.contains("cpu_halffloats") && body["cpu_halffloats"].is_number()) {
            cpu_halffloats = body["cpu_halffloats"].get<int>();
        }
        double bytes_per_element = cpu_halffloats > 0 ? 2.0 : 4.0;
        double bytes = static_cast<double>(element_count) * bytes_per_element;
        double cpu_gb = bytesToGb(static_cast<size_t>(bytes < 0.0 ? 0.0 : bytes));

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

void SolverHttpServer::handleSolveStart(const HttpRequest& request, int client_fd) {
    json body;
    try {
        body = request.body.empty() ? json::object() : json::parse(request.body);
    } catch (const std::exception& exc) {
        writeJsonError(client_fd, 400, std::string("invalid JSON body: ") + exc.what());
        return;
    }

    auto readString = [&](const char* key, std::string& out) -> bool {
        if (!body.contains(key) || !body[key].is_string()) return false;
        out = body[key].get<std::string>();
        return true;
    };

    std::string engine = "cpu_pcfr";
    readString("engine", engine);
    engine = toLower(engine);

    std::string range_oop;
    std::string range_ip;
    std::string board;
    {
        std::lock_guard<std::mutex> guard(mutex_);
        range_oop = tree_range_oop_;
        range_ip = tree_range_ip_;
        board = tree_board_;
    }
    readString("range_oop", range_oop);
    readString("range_ip", range_ip);
    readString("board", board);

    int iterations = 500;
    if (body.contains("iterations") && body["iterations"].is_number()) {
        iterations = body["iterations"].get<int>();
    }
    if (iterations < 1) iterations = 1;

    float accuracy = 0.5f;
    if (body.contains("accuracy") && body["accuracy"].is_number()) {
        accuracy = body["accuracy"].get<float>();
    }

    int log_interval = 20;
    if (body.contains("log_interval") && body["log_interval"].is_number()) {
        log_interval = body["log_interval"].get<int>();
    }
    if (log_interval < 1) log_interval = 1;

    int threads = static_cast<int>(std::thread::hardware_concurrency());
    if (threads < 1) threads = 1;
    if (body.contains("threads") && body["threads"].is_number()) {
        threads = body["threads"].get<int>();
    }
    if (threads < 1) threads = 1;

    bool use_isomorphism = true;
    if (body.contains("use_isomorphism") && body["use_isomorphism"].is_boolean()) {
        use_isomorphism = body["use_isomorphism"].get<bool>();
    }

    int cpu_halffloats = 0;
    if (body.contains("cpu_halffloats") && body["cpu_halffloats"].is_number()) {
        cpu_halffloats = body["cpu_halffloats"].get<int>();
    }

    int gpu_count = 1;
    if (body.contains("gpu_count") && body["gpu_count"].is_number()) {
        gpu_count = body["gpu_count"].get<int>();
    }
    if (gpu_count < 1) gpu_count = 1;

    std::string gpu_mode = "single";
    readString("gpu_mode", gpu_mode);
    gpu_mode = toLower(gpu_mode);

    SolverEngine solver_engine = SolverEngine::CPU_PCFR;
    GpuLaunchOptions launch_options;
    GpuPrecisionConfig precision_config = GpuPrecisionConfig::fromFp16Toggle(false);
    bool precision_set = false;
    std::string precision_name = "fp32";
    readString("precision", precision_name);
    precision_name = toLower(precision_name);

    if (engine == "gpu_hip" || engine == "hip" || engine == "gpu") {
#ifdef USE_GPU_HIP
        solver_engine = SolverEngine::GPU_HIP;
        if (gpu_mode == "single") {
            launch_options.mode = GpuLaunchMode::Single;
            launch_options.device_count = 0;
        } else if (gpu_mode == "multi" || gpu_mode == "all" || gpu_mode == "multi_all") {
            launch_options.mode = GpuLaunchMode::MultiAll;
            launch_options.device_count = 0;
        } else if (gpu_mode == "count" || gpu_mode == "multi_count") {
            launch_options.mode = GpuLaunchMode::MultiCount;
            launch_options.device_count = gpu_count;
        } else if (gpu_mode == "auto" || gpu_mode == "env" || gpu_mode == "environment") {
            launch_options.mode = GpuLaunchMode::Environment;
            launch_options.device_count = 0;
        } else {
            writeJsonError(client_fd, 400, "unknown gpu_mode: " + gpu_mode);
            return;
        }
        GpuPrecisionPreset preset = GpuPrecisionPreset::FP32;
        if (!gpuParsePrecisionPreset(precision_name, &preset)) {
            writeJsonError(client_fd, 400, "unknown precision: " + precision_name);
            return;
        }
        precision_config = GpuPrecisionConfig::fromPreset(preset);
        precision_set = true;
#else
        writeJsonError(client_fd, 400, "server built without USE_GPU_HIP; gpu_hip engine unavailable");
        return;
#endif
    } else if (engine == "cpu_pcfr" || engine == "cpu") {
        solver_engine = SolverEngine::CPU_PCFR;
    } else {
        writeJsonError(client_fd, 400, "unknown engine: " + engine);
        return;
    }

    {
        std::lock_guard<std::mutex> guard(mutex_);
        if (state_ == State::Building || state_ == State::Solving) {
            writeJsonError(client_fd, 409, "a tree is already being built or solved");
            return;
        }
        if (!solver_ || !has_tree_) {
            writeJsonError(client_fd, 400, "no tree built yet; call /tree/build first");
            return;
        }
        if (range_oop.empty() || range_ip.empty() || board.empty()) {
            writeJsonError(client_fd, 400, "missing 'range_oop'/'range_ip'/'board' for solve");
            return;
        }
        stopSolverThreadLocked();
        setStateLocked(State::Solving);
        solve_started_at_ = std::chrono::steady_clock::now();
        elapsed_ms_ = 0;
        last_session_error_.clear();
        last_max_iterations_ = iterations;
        job_id_ = std::to_string(std::chrono::system_clock::now().time_since_epoch().count());
        solve_halffloats_ = cpu_halffloats;
        solver_thread_ = std::thread([this, range_oop, range_ip, board, iterations, log_interval,
                                      accuracy, use_isomorphism, cpu_halffloats, threads,
                                      solver_engine, launch_options, precision_config,
                                      precision_set]() {
            auto started = std::chrono::steady_clock::now();
            try {
                PokerSolver* ps = nullptr;
                {
                    std::lock_guard<std::mutex> guard(mutex_);
                    ps = solver_.get();
                }
                if (!ps) {
                    throw std::runtime_error("solver session was released");
                }
                ps->buildSolverOnly(range_ip, range_oop, board, "", iterations, log_interval,
                                    "discounted_cfr", -1, accuracy, use_isomorphism,
                                    cpu_halffloats, threads, solver_engine, launch_options,
                                    precision_config, precision_set);
                reapplyLockedStrategies(*ps, cpu_halffloats);
                ps->train();
                auto finished = std::chrono::steady_clock::now();
                std::lock_guard<std::mutex> guard(mutex_);
                elapsed_ms_ = std::chrono::duration_cast<std::chrono::milliseconds>(finished - started).count();
                setStateLocked(State::Solved);
            } catch (const std::exception& exc) {
                auto finished = std::chrono::steady_clock::now();
                std::lock_guard<std::mutex> guard(mutex_);
                elapsed_ms_ = std::chrono::duration_cast<std::chrono::milliseconds>(finished - started).count();
                setStateLocked(State::Error, exc.what());
            } catch (...) {
                auto finished = std::chrono::steady_clock::now();
                std::lock_guard<std::mutex> guard(mutex_);
                elapsed_ms_ = std::chrono::duration_cast<std::chrono::milliseconds>(finished - started).count();
                setStateLocked(State::Error, "unknown solver failure");
            }
        });
    }

    json response;
    response["status"] = "started";
    response["job_id"] = job_id_;
    writeResponse(client_fd, 202, response.dump());
}

void SolverHttpServer::handleSolveStatus(int client_fd) {
    json payload;
    {
        std::lock_guard<std::mutex> guard(mutex_);
        payload["state"] = stateName(state_);
        payload["job_id"] = job_id_;
        payload["elapsed_ms"] = (state_ == State::Solving)
            ? std::chrono::duration_cast<std::chrono::milliseconds>(
                  std::chrono::steady_clock::now() - solve_started_at_).count()
            : elapsed_ms_;
        payload["error"] = last_session_error_;
        int iteration = 0;
        int max_iterations = 0;
        double exploitability = 0.0;
        max_iterations = last_max_iterations_;
        if (solver_) {
            std::shared_ptr<Solver> solver = solver_->get_solver();
            if (solver) {
                iteration = solver->last_iteration;
                exploitability = solver->last_exploitability;
            }
        }
        payload["iteration"] = iteration;
        payload["max_iterations"] = max_iterations;
        payload["exploitability"] = exploitability;
    }

    payload["gpu_telemetry"] = json();
#ifdef USE_GPU_HIP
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
                telemetry["devices"] = json::array();
                for (const auto& dev : snapshot.devices) {
                    json entry;
                    entry["device_id"] = dev.device_id;
                    entry["name"] = dev.name;
                    entry["arch"] = dev.arch;
                    entry["vram_total_gb"] = dev.vram_total_gb;
                    entry["vram_used_gb"] = dev.vram_used_gb;
                    entry["vram_free_gb"] = dev.vram_free_gb;
                    telemetry["devices"].push_back(entry);
                }
                payload["gpu_telemetry"] = telemetry;
            }
        }
    }
#endif

    writeResponse(client_fd, 200, payload.dump());
}

void SolverHttpServer::handleSolveStop(int client_fd) {
    bool solving = false;
    {
        std::lock_guard<std::mutex> guard(mutex_);
        solving = (state_ == State::Solving);
        if (solving && solver_) {
            solver_->stop();
        }
    }

    json payload;
    payload["status"] = solving ? "stopping" : "idle";
    writeResponse(client_fd, 200, payload.dump());
}

void SolverHttpServer::handleSolveNode(const HttpRequest& request, int client_fd) {
    std::string node_id = "root";
    std::string cards;
    {
        auto params = parseQueryString(request.query);
        for (const auto& param : params) {
            const std::string& key = param.first;
            const std::string& value = param.second;
            if (key == "node_id") node_id = value;
            else if (key == "cards") cards = value;
        }
    }

    std::shared_ptr<GameTree> tree;
    std::shared_ptr<Solver> solver;
    State state_snapshot = State::Idle;
    std::string tree_range_oop_snapshot;
    std::string tree_range_ip_snapshot;
    std::string tree_board_snapshot;
    int tree_round_snapshot = 0;
    std::unordered_map<std::string, NodeLockState> locks_snapshot;
    {
        std::lock_guard<std::mutex> guard(mutex_);
        if (!solver_ || !has_tree_) {
            writeJsonError(client_fd, 400, "no tree built yet; call /tree/build first");
            return;
        }
        state_snapshot = state_;
        tree = solver_->get_game_tree();
        solver = solver_->get_solver();
        tree_range_oop_snapshot = tree_range_oop_;
        tree_range_ip_snapshot = tree_range_ip_;
        tree_board_snapshot = tree_board_;
        tree_round_snapshot = tree_round_;
        locks_snapshot = locked_strategies_;
    }

    if (!tree) {
        writeJsonError(client_fd, 400, "no tree available");
        return;
    }

    std::shared_ptr<GameTreeNode> node;
    if (node_id == "root") {
        node = tree->getRoot();
    } else {
        node = tree->findNodeById(node_id);
    }
    if (!node) {
        writeJsonError(client_fd, 404, "node not found: " + node_id);
        return;
    }

    std::vector<Card> deal_cards;
    if (!cards.empty()) {
        std::vector<std::string> card_list = splitCommaTrim(cards);
        try {
            for (const auto& card : card_list) {
                if (card.empty()) continue;
                int card_int = Card::strCard2int(card);
                deal_cards.emplace_back(Card::intCard2Str(card_int));
            }
        } catch (const std::exception& exc) {
            writeJsonError(client_fd, 400, std::string("invalid cards: ") + exc.what());
            return;
        }
    }

    json response;
    response["node_id"] = node->getNodeId();
    response["round"] = GameTreeNode::gameRound2int(node->getRound());
    response["pot"] = node->getPot();

    GameTreeNode::GameTreeNodeType type = node->getType();
    if (type == GameTreeNode::GameTreeNodeType::ACTION) {
        response["type"] = "action";
        std::shared_ptr<ActionNode> action_node = std::static_pointer_cast<ActionNode>(node);
        response["player"] = action_node->getPlayer();
        auto& actions = action_node->getActions();
        auto& children = action_node->getChildrens();
        json actions_json = json::array();
        for (size_t i = 0; i < actions.size(); ++i) {
            json action;
            action["action"] = actions[i].pokerActionToString(actions[i].getAction());
            action["amount"] = actions[i].getAmount();
            if (i < children.size() && children[i]) {
                action["child_node_id"] = children[i]->getNodeId();
                action["is_locked"] = false;
            }
            actions_json.push_back(action);
        }
        response["actions"] = actions_json;

        bool solved = (state_snapshot == State::Solved);
        bool solving = (state_snapshot == State::Solving);
        int live_iteration = 0;
        if (solving && solver) {
            std::lock_guard<std::mutex> tree_guard(solver->cpu_tree_mutex_);
            live_iteration = solver->last_iteration;
        }
        bool has_live_data = solver && ((solved) || (solving && live_iteration > 0));
        if (has_live_data) {
            try {
                auto combos = action_node->player_privates;
                json combos_json = json::array();
                if (combos) {
                    for (const auto& pc : *combos) {
                        combos_json.push_back(pc.toString());
                    }
                }
                response["combos"] = combos_json;
                if (solving) {
                    response["is_solving"] = true;
                    response["iteration"] = live_iteration;
                }
                response["strategy"] = solver->get_strategy(action_node, deal_cards);
                response["evs"] = solver->get_evs(action_node, deal_cards);
            } catch (const std::exception& exc) {
                response["strategy_error"] = exc.what();
            }
        } else {
            // Pre-solve browsing (State::Idle, or State::Solving before the first
            // iteration completes): expand the acting player's range against the
            // board to enumerate combos and emit a uniform strategy tensor.
            if (solving) {
                response["is_solving"] = true;
                response["iteration"] = 0;
            }
            response["is_presolve"] = true;
            try {
                int player = action_node->getPlayer();
                std::string range_str = (player == 1) ? tree_range_oop_snapshot : tree_range_ip_snapshot;
                std::vector<int> board_ints;
                if (!tree_board_snapshot.empty()) {
                    for (const auto& c : splitCommaTrim(tree_board_snapshot)) {
                        if (c.empty()) continue;
                        board_ints.push_back(Card::strCard2int(c));
                    }
                }
                std::vector<PrivateCards> combos;
                if (!range_str.empty()) {
                    combos = PrivateRangeConverter::rangeStr2Cards(range_str, board_ints);
                }
                // Mirror PCfrSolver::get_strategy: take only the trailing runout
                // cards expected at this node and mask combos intersecting them.
                int expected = GameTreeNode::gameRound2int(node->getRound()) - tree_round_snapshot;
                if (expected < 0) expected = 0;
                std::vector<Card> expected_deal_cards;
                if ((int)deal_cards.size() > expected) {
                    expected_deal_cards.assign(deal_cards.end() - expected, deal_cards.end());
                } else {
                    expected_deal_cards = deal_cards;
                }
                uint64_t blocked_cards_long = 0;
                for (auto& card : expected_deal_cards) {
                    blocked_cards_long |= Card::boardInt2long(Card::strCard2int(card.getCard()));
                }
                json combos_json = json::array();
                for (const auto& pc : combos) {
                    combos_json.push_back(pc.toString());
                }
                response["combos"] = combos_json;

                size_t action_count = actions.size();
                size_t combo_count = combos.size();
                // strategy layout: 52 x 52 x action_count
                const size_t kRank = 52;
                std::vector<float> tensor(kRank * kRank * action_count, 0.0f);
                auto flatIndex = [&](size_t c1, size_t c2, size_t a) -> size_t {
                    return (c1 * kRank + c2) * action_count + a;
                };
                float uniform = action_count > 0 ? (1.0f / static_cast<float>(action_count)) : 0.0f;
                for (const auto& pc : combos) {
                    int c1 = pc.card1;
                    int c2 = pc.card2;
                    if (c1 < 0 || c1 >= static_cast<int>(kRank) || c2 < 0 || c2 >= static_cast<int>(kRank)) continue;
                    uint64_t combo_long = Card::boardInt2long(c1) | Card::boardInt2long(c2);
                    if (blocked_cards_long != 0 && (combo_long & blocked_cards_long) != 0) continue;
                    for (size_t a = 0; a < action_count; ++a) {
                        tensor[flatIndex(static_cast<size_t>(c1), static_cast<size_t>(c2), a)] = uniform;
                    }
                }
                // Overlay any matching lock for normalized node id + "#" + deal_index.
                int deal_index = 0;
                auto lock_it = locks_snapshot.find(node->getNodeId() + "#" + std::to_string(deal_index));
                if (lock_it != locks_snapshot.end()) {
                    const NodeLockState& lock_state = lock_it->second;
                    if (action_count > 0 && combo_count > 0 &&
                        lock_state.strategy.size() == action_count * combo_count) {
                        for (size_t ci = 0; ci < combo_count; ++ci) {
                            bool active = true;
                            if (ci < lock_state.mask.size()) active = lock_state.mask[ci];
                            if (!active) continue;
                            const auto& pc = combos[ci];
                            int c1 = pc.card1;
                            int c2 = pc.card2;
                            if (c1 < 0 || c1 >= static_cast<int>(kRank) || c2 < 0 || c2 >= static_cast<int>(kRank)) continue;
                            for (size_t a = 0; a < action_count; ++a) {
                                tensor[flatIndex(static_cast<size_t>(c1), static_cast<size_t>(c2), a)] =
                                    lock_state.strategy[a * combo_count + ci];
                            }
                        }
                        response["is_locked"] = true;
                        for (auto& act : response["actions"]) {
                            if (act.is_object()) act["is_locked"] = true;
                        }
                    }
                }
                // Emit as 52 x 52 x action_count to match the live strategy layout.
                json tensor_json = json::array();
                for (size_t c1 = 0; c1 < kRank; ++c1) {
                    json row = json::array();
                    for (size_t c2 = 0; c2 < kRank; ++c2) {
                        json cell = json::array();
                        for (size_t a = 0; a < action_count; ++a) {
                            cell.push_back(tensor[flatIndex(c1, c2, a)]);
                        }
                        row.push_back(std::move(cell));
                    }
                    tensor_json.push_back(std::move(row));
                }
                response["strategy"] = tensor_json;
                response["strategy_shape"] = json::array({52, 52, static_cast<int>(action_count)});
            } catch (const std::exception& exc) {
                response["strategy_error"] = exc.what();
            }
        }
    } else if (type == GameTreeNode::GameTreeNodeType::CHANCE) {
        response["type"] = "chance";
        std::shared_ptr<ChanceNode> chance_node = std::static_pointer_cast<ChanceNode>(node);
        auto child = chance_node->getChildren();
        if (child) {
            response["child_node_id"] = child->getNodeId();
        }
    } else if (type == GameTreeNode::GameTreeNodeType::SHOWDOWN) {
        response["type"] = "showdown";
    } else {
        response["type"] = "terminal";
    }

    writeResponse(client_fd, 200, response.dump());
}

void SolverHttpServer::handleSolveLock(const HttpRequest& request, int client_fd) {
    json body;
    try {
        body = request.body.empty() ? json::object() : json::parse(request.body);
    } catch (const std::exception& exc) {
        writeJsonError(client_fd, 400, std::string("invalid JSON body: ") + exc.what());
        return;
    }

    int active_locks = 0;
    {
        std::lock_guard<std::mutex> guard(mutex_);
        if (state_ == State::Solving) {
            writeJsonError(client_fd, 409, "solver is running; stop it before changing locks");
            return;
        }
        if (body.contains("clear_all") && body["clear_all"].is_boolean() && body["clear_all"].get<bool>()) {
            locked_strategies_.clear();
            active_locks = 0;
        } else {
            std::string node_id;
            int deal_index = 0;
            if (!body.contains("node_id") || !body["node_id"].is_string()) {
                writeJsonError(client_fd, 400, "missing or invalid 'node_id'");
                return;
            }
            node_id = body["node_id"].get<std::string>();
            if (body.contains("deal_index") && body["deal_index"].is_number()) {
                deal_index = body["deal_index"].get<int>();
            }
            if (!body.contains("strategy") || !body["strategy"].is_array()) {
                writeJsonError(client_fd, 400, "missing or invalid 'strategy'");
                return;
            }
            NodeLockState state;
            for (const auto& entry : body["strategy"]) {
                if (!entry.is_number()) {
                    writeJsonError(client_fd, 400, "'strategy' must contain numbers");
                    return;
                }
                state.strategy.push_back(entry.get<float>());
            }
            if (body.contains("mask") && body["mask"].is_array()) {
                for (const auto& entry : body["mask"]) {
                    state.mask.push_back(entry.is_boolean() ? entry.get<bool>() : (entry.is_number() && entry.get<int>() != 0));
                }
            }
            if (!state.mask.empty()) {
                size_t combo_count = 0;
                bool found_node = false;
                size_t action_count = 0;
                if (solver_) {
                    auto tree = solver_->get_game_tree();
                    if (tree) {
                        auto node = (node_id == "root") ? tree->getRoot() : tree->findNodeById(node_id);
                        if (node && node->getType() == GameTreeNode::GameTreeNodeType::ACTION) {
                            auto action_node = std::static_pointer_cast<ActionNode>(node);
                            action_count = action_node->getActions().size();
                            if (action_node->player_privates) {
                                combo_count = action_node->player_privates->size();
                                found_node = true;
                            }
                        }
                    }
                }
                if (!found_node && action_count > 0) {
                    // Pre-solve: player_privates is not yet populated, so derive the
                    // combo count from the acting player's range against the board.
                    int player = 1;
                    if (solver_) {
                        auto tree = solver_->get_game_tree();
                        if (tree) {
                            auto node = (node_id == "root") ? tree->getRoot() : tree->findNodeById(node_id);
                            if (node && node->getType() == GameTreeNode::GameTreeNodeType::ACTION) {
                                player = std::static_pointer_cast<ActionNode>(node)->getPlayer();
                            }
                        }
                    }
                    std::vector<int> board_ints;
                    for (const auto& c : splitCommaTrim(tree_board_)) {
                        if (c.empty()) continue;
                        try { board_ints.push_back(Card::strCard2int(c)); } catch (...) {}
                    }
                    const std::string& range_str = (player == 1) ? tree_range_oop_ : tree_range_ip_;
                    if (!range_str.empty()) {
                        try {
                            combo_count = PrivateRangeConverter::rangeStr2Cards(range_str, board_ints).size();
                            found_node = true;
                        } catch (...) {}
                    }
                }
                if (found_node) {
                    if (action_count == 0 || state.strategy.size() % action_count != 0) {
                        writeJsonError(client_fd, 400, "'strategy' length must be action_count * range_size");
                        return;
                    }
                    size_t range_size = state.strategy.size() / action_count;
                    if (range_size != combo_count || state.mask.size() != range_size) {
                        writeJsonError(client_fd, 400, "'mask' must have one entry per private hand combo (range_size)");
                        return;
                    }
                } else if (state.mask.size() == state.strategy.size()) {
                    writeJsonError(client_fd, 400, "'mask' must have one entry per private hand combo, not per action*combo");
                    return;
                }
            }
            std::string normalized_node_id = node_id;
            if (node_id == "root") {
                normalized_node_id = "ROOT";
                if (solver_) {
                    auto tree = solver_->get_game_tree();
                    if (tree) {
                        auto root = tree->getRoot();
                        if (root) normalized_node_id = root->getNodeId();
                    }
                }
            }
            locked_strategies_[normalized_node_id + "#" + std::to_string(deal_index)] = state;
            active_locks = static_cast<int>(locked_strategies_.size());
        }
    }

    json response;
    response["status"] = "ok";
    response["active_locks"] = active_locks;
    writeResponse(client_fd, 200, response.dump());
}

void SolverHttpServer::reapplyLockedStrategies(PokerSolver& ps, int use_halffloats) {
    std::unordered_map<std::string, NodeLockState> locks;
    {
        std::lock_guard<std::mutex> guard(mutex_);
        locks = locked_strategies_;
    }
    if (locks.empty()) return;

    auto tree = ps.get_game_tree();
    if (!tree) return;

    for (const auto& kv : locks) {
        const std::string& key = kv.first;
        const NodeLockState& state = kv.second;
        size_t hash_pos = key.find('#');
        if (hash_pos == std::string::npos) continue;
        std::string id = key.substr(0, hash_pos);
        int deal_index = 0;
        try {
            deal_index = std::stoi(key.substr(hash_pos + 1));
        } catch (...) {
            continue;
        }
        auto node = (id == "root") ? tree->getRoot() : tree->findNodeById(id);
        if (!node || node->getType() != GameTreeNode::GameTreeNodeType::ACTION) continue;
        auto action_node = std::static_pointer_cast<ActionNode>(node);
        auto trainable = action_node->getTrainable(deal_index, true, use_halffloats);
        if (!trainable) continue;
        try {
            trainable->lockStrategy(state.strategy, state.mask);
        } catch (...) {
            // ignore individual lock failures
        }
    }
}

namespace {

json parseJsonObjectOrEmpty(const std::string& body, std::string& error) {
    if (body.empty()) return json::object();
    try {
        json parsed = json::parse(body);
        if (!parsed.is_object()) {
            error = "JSON body must be an object";
            return json();
        }
        return parsed;
    } catch (const std::exception& exc) {
        error = std::string("invalid JSON body: ") + exc.what();
        return json();
    }
}

std::string jsonStringOr(const json& obj, const char* key, const std::string& fallback) {
    if (obj.is_object() && obj.contains(key) && obj[key].is_string()) {
        return obj[key].get<std::string>();
    }
    return fallback;
}

bool jsonFloatOr(const json& obj, const char* key, float& out) {
    if (obj.is_object() && obj.contains(key) && obj[key].is_number()) {
        out = obj[key].get<float>();
        return true;
    }
    return false;
}

// Rebuilds a PokerSolver (tree + solver) from a tree-build JSON config,
// mirroring handleTreeBuild without running a solve.
std::unique_ptr<PokerSolver> buildSolverFromJsonConfig(const json& cfg, int max_iterations,
                                                       const std::string& mode,
                                                       const std::string& resource_dir,
                                                       std::string& error) {
    if (!cfg.is_object()) {
        error = "config_text must be a JSON object";
        return nullptr;
    }
    float pot = 0.0f;
    float effective_stack = 0.0f;
    if (!jsonFloatOr(cfg, "pot", pot) || pot <= 0.0f) {
        error = "config_text missing or invalid 'pot'";
        return nullptr;
    }
    if (!jsonFloatOr(cfg, "effective_stack", effective_stack) || effective_stack <= 0.0f) {
        error = "config_text missing or invalid 'effective_stack'";
        return nullptr;
    }
    std::string board = jsonStringOr(cfg, "board", "");
    std::vector<std::string> board_cards = splitCommaTrim(board);
    board_cards.erase(std::remove_if(board_cards.begin(), board_cards.end(),
                                     [](const std::string& c) { return c.empty(); }),
                      board_cards.end());
    if (board_cards.size() != 3 && board_cards.size() != 4 && board_cards.size() != 5) {
        error = "config_text 'board' must contain 3, 4 or 5 cards";
        return nullptr;
    }
    std::string range_oop = jsonStringOr(cfg, "range_oop", "");
    std::string range_ip = jsonStringOr(cfg, "range_ip", "");
    if (range_oop.empty() || range_ip.empty()) {
        error = "config_text missing 'range_oop' or 'range_ip'";
        return nullptr;
    }

    // Mirror the default bet-size settings used by handleTreeBuild so the
    // rebuilt tree matches the one the solve was trained on.
    auto readSizes = [](const json& node, std::vector<float>& out) {
        if (!node.is_array()) return;
        out.clear();
        for (const auto& entry : node) {
            if (entry.is_number()) out.push_back(entry.get<float>());
        }
    };
    auto readPlayerStreet = [&](const json& player, const char* street,
                                std::vector<float>& bets,
                                std::vector<float>& raises,
                                std::vector<float>& donks,
                                bool& allin) {
        if (!player.is_object() || !player.contains(street) || !player[street].is_object()) return;
        const json& node = player[street];
        if (node.contains("bet")) readSizes(node["bet"], bets);
        if (node.contains("raise")) readSizes(node["raise"], raises);
        if (node.contains("donk")) readSizes(node["donk"], donks);
        if (node.contains("allin") && node["allin"].is_boolean()) allin = node["allin"].get<bool>();
    };

    std::vector<float> base_flop_bets{50.0f};
    std::vector<float> base_turn_bets{50.0f};
    std::vector<float> base_river_bets{50.0f};
    bool base_allin = true;
    if (cfg.contains("bet_sizes") && cfg["bet_sizes"].is_object()) {
        const json& bets = cfg["bet_sizes"];
        if (bets.contains("flop")) readSizes(bets["flop"], base_flop_bets);
        if (bets.contains("turn")) readSizes(bets["turn"], base_turn_bets);
        if (bets.contains("river")) readSizes(bets["river"], base_river_bets);
        if (bets.contains("allin") && bets["allin"].is_boolean()) {
            base_allin = bets["allin"].get<bool>();
        }
    }

    std::vector<float> oop_flop_bets = base_flop_bets;
    std::vector<float> oop_turn_bets = base_turn_bets;
    std::vector<float> oop_river_bets = base_river_bets;
    std::vector<float> oop_flop_raises{60.0f};
    std::vector<float> oop_turn_raises{60.0f};
    std::vector<float> oop_river_raises{60.0f};
    std::vector<float> oop_flop_donks;
    std::vector<float> oop_turn_donks;
    std::vector<float> oop_river_donks;
    bool oop_flop_allin = base_allin;
    bool oop_turn_allin = base_allin;
    bool oop_river_allin = base_allin;

    std::vector<float> ip_flop_bets = base_flop_bets;
    std::vector<float> ip_turn_bets = base_turn_bets;
    std::vector<float> ip_river_bets = base_river_bets;
    std::vector<float> ip_flop_raises{60.0f};
    std::vector<float> ip_turn_raises{60.0f};
    std::vector<float> ip_river_raises{60.0f};
    std::vector<float> ip_flop_donks;
    std::vector<float> ip_turn_donks;
    std::vector<float> ip_river_donks;
    bool ip_flop_allin = base_allin;
    bool ip_turn_allin = base_allin;
    bool ip_river_allin = base_allin;

    if (cfg.contains("oop") && cfg["oop"].is_object()) {
        const json& oop = cfg["oop"];
        readPlayerStreet(oop, "flop", oop_flop_bets, oop_flop_raises, oop_flop_donks, oop_flop_allin);
        readPlayerStreet(oop, "turn", oop_turn_bets, oop_turn_raises, oop_turn_donks, oop_turn_allin);
        readPlayerStreet(oop, "river", oop_river_bets, oop_river_raises, oop_river_donks, oop_river_allin);
    }
    if (cfg.contains("ip") && cfg["ip"].is_object()) {
        const json& ip = cfg["ip"];
        readPlayerStreet(ip, "flop", ip_flop_bets, ip_flop_raises, ip_flop_donks, ip_flop_allin);
        readPlayerStreet(ip, "turn", ip_turn_bets, ip_turn_raises, ip_turn_donks, ip_turn_allin);
        readPlayerStreet(ip, "river", ip_river_bets, ip_river_raises, ip_river_donks, ip_river_allin);
    }

    float raise_limit_value = 2.0f;
    float allin_threshold = 0.67f;
    if (cfg.contains("raise_limit") && cfg["raise_limit"].is_number()) {
        raise_limit_value = cfg["raise_limit"].get<float>();
    }
    if (cfg.contains("allin_threshold") && cfg["allin_threshold"].is_number()) {
        allin_threshold = cfg["allin_threshold"].get<float>();
    }
    int raise_limit = static_cast<int>(raise_limit_value);
    if (raise_limit < 1) raise_limit = 1;

    int current_round = 1;
    if (board_cards.size() == 4) current_round = 2;
    else if (board_cards.size() == 5) current_round = 3;

    float oop_commit = pot / 2.0f;
    float ip_commit = pot / 2.0f;
    float stack = effective_stack + pot / 2.0f;

    StreetSetting flop_ip(ip_flop_bets, ip_flop_raises, std::vector<float>{}, ip_flop_allin);
    StreetSetting turn_ip(ip_turn_bets, ip_turn_raises, std::vector<float>{}, ip_turn_allin);
    StreetSetting river_ip(ip_river_bets, ip_river_raises, std::vector<float>{}, ip_river_allin);
    StreetSetting flop_oop(oop_flop_bets, oop_flop_raises, oop_flop_donks, oop_flop_allin);
    StreetSetting turn_oop(oop_turn_bets, oop_turn_raises, oop_turn_donks, oop_turn_allin);
    StreetSetting river_oop(oop_river_bets, oop_river_raises, oop_river_donks, oop_river_allin);
    GameTreeBuildingSettings settings(flop_ip, turn_ip, river_ip, flop_oop, turn_oop, river_oop);

    std::string suits = "c,d,h,s";
    std::string ranks = "2,3,4,5,6,7,8,9,T,J,Q,K,A";
    int compairer_lines = 2598961;
    std::string base_dir = resource_dir.empty() ? "./resources" : resource_dir;
    while (base_dir.size() > 1 && base_dir.back() == '/') base_dir.pop_back();
    const std::string probe_rel = (toLower(mode) == "shortdeck" || toLower(mode) == "short_deck")
        ? "/compairer/card5_dic_zipped_shortdeck.bin"
        : "/compairer/card5_dic_zipped.bin";
    if (::access((base_dir + probe_rel).c_str(), R_OK) != 0) {
        const char* fallbacks[] = {"./src/resources", "../src/resources", "./resources"};
        for (const char* cand : fallbacks) {
            if (::access((std::string(cand) + probe_rel).c_str(), R_OK) == 0) {
                base_dir = cand;
                break;
            }
        }
    }
    std::string compairer_file = base_dir + "/compairer/card5_dic_sorted.txt";
    std::string compairer_bin = base_dir + "/compairer/card5_dic_zipped.bin";
    if (toLower(mode) == "shortdeck" || toLower(mode) == "short_deck") {
        suits = "c,d,h,s";
        ranks = "6,7,8,9,T,J,Q,K,A";
        compairer_lines = 376992;
        compairer_file = base_dir + "/compairer/card5_dic_sorted_shortdeck.txt";
        compairer_bin = base_dir + "/compairer/card5_dic_zipped_shortdeck.bin";
    }

    std::unique_ptr<PokerSolver> fresh(
        new PokerSolver(ranks, suits, compairer_file, compairer_lines, compairer_bin));
    fresh->build_game_tree(oop_commit, ip_commit, current_round, raise_limit, 0.5f, 1.0f,
                           stack, settings, allin_threshold);
    // build_game_tree only constructs the tree and clears solver_; create the
    // concrete solver instance (as handleTreeBuild/QSolverJob do) so
    // load_solve_from_file() has a live solver to populate.
    int iterations = max_iterations > 0 ? max_iterations : 1;
    fresh->buildSolverOnly(range_ip, range_oop, board, "", iterations, 100,
                           "discounted_cfr", -1, 0.05f, true, 0, 1,
                           SolverEngine::CPU_PCFR);
    return fresh;
}

}  // namespace

void SolverHttpServer::handleSolveLogs(const HttpRequest& request, int client_fd) {
    uint64_t since = 0;
    int limit = 200;
    auto params = parseQueryString(request.query);
    for (const auto& param : params) {
        if (param.first == "since" && !param.second.empty()) {
            try { since = static_cast<uint64_t>(std::stoull(param.second)); } catch (...) {}
        } else if (param.first == "limit" && !param.second.empty()) {
            try { limit = std::stoi(param.second); } catch (...) {}
        }
    }
    if (limit < 0) limit = 0;
    if (limit > static_cast<int>(kLogRingCapacity)) limit = static_cast<int>(kLogRingCapacity);

    json lines = json::array();
    uint64_t next_seq = 1;
    {
        LogRing& ring = logRing();
        std::lock_guard<std::mutex> guard(ring.mutex);
        next_seq = ring.next_seq;
        for (const auto& entry : ring.entries) {
            if (entry.seq < since) continue;
            if (static_cast<int>(lines.size()) >= limit) break;
            json item;
            item["seq"] = entry.seq;
            item["level"] = entry.level;
            item["text"] = entry.text;
            lines.push_back(item);
        }
    }
    json payload;
    payload["lines"] = lines;
    payload["next_seq"] = next_seq;
    writeResponse(client_fd, 200, payload.dump());
}

void SolverHttpServer::handleSolveLogsClear(int client_fd) {
    uint64_t next_seq = 1;
    {
        LogRing& ring = logRing();
        std::lock_guard<std::mutex> guard(ring.mutex);
        ring.entries.clear();
        next_seq = ring.next_seq;
    }
    json payload;
    payload["status"] = "ok";
    payload["next_seq"] = next_seq;
    writeResponse(client_fd, 200, payload.dump());
}

void SolverHttpServer::handleSolveExport(int client_fd) {
    std::shared_ptr<Solver> solver;
    std::string config_text;
    double exploitability = 0.0;
    bool is_node_locked = false;
    {
        std::lock_guard<std::mutex> guard(mutex_);
        if (state_ != State::Solved || !solver_ || !solver_->get_solver()) {
            writeJsonError(client_fd, 409, "no solved session to export");
            return;
        }
        solver = solver_->get_solver();
        config_text = tree_config_json_;
        exploitability = static_cast<double>(solver->last_exploitability);
        is_node_locked = !locked_strategies_.empty();
    }

    json metadata = json::object();
    metadata["metadata"] = json::object();
    std::string metadata_str = metadata.dump();

    std::string temp_path = makeTempPath("export.txs");
    bool ok = solver->save_solve_to_file(temp_path, config_text, metadata_str);
    if (!ok) {
        ::unlink(temp_path.c_str());
        writeJsonError(client_fd, 500, "failed to write compressed solve file");
        return;
    }

    std::string blob;
    {
        std::ifstream in(temp_path, std::ios::binary);
        if (in) {
            blob.assign(std::istreambuf_iterator<char>(in), std::istreambuf_iterator<char>());
        }
    }
    ::unlink(temp_path.c_str());
    if (blob.empty()) {
        writeJsonError(client_fd, 500, "failed to read compressed solve file");
        return;
    }

    json payload;
    payload["status"] = "ok";
    payload["exploitability"] = exploitability;
    payload["is_node_locked"] = is_node_locked;
    payload["size_bytes"] = static_cast<int>(blob.size());
    payload["config_text"] = config_text;
    payload["blob_b64"] = base64Encode(blob);
    writeResponse(client_fd, 200, payload.dump());
}

void SolverHttpServer::handleSolveImport(const HttpRequest& request, int client_fd) {
    std::string parse_error;
    json body = parseJsonObjectOrEmpty(request.body, parse_error);
    if (!parse_error.empty()) {
        writeJsonError(client_fd, 400, parse_error);
        return;
    }
    std::string blob_b64 = jsonStringOr(body, "blob_b64", "");
    std::string config_text = jsonStringOr(body, "config_text", "");
    if (blob_b64.empty()) {
        writeJsonError(client_fd, 400, "missing 'blob_b64'");
        return;
    }

    std::string blob;
    if (!base64Decode(blob_b64, blob)) {
        writeJsonError(client_fd, 400, "invalid base64 in 'blob_b64'");
        return;
    }

    std::string temp_path = makeTempPath("import.txs");
    {
        std::ofstream out(temp_path, std::ios::binary);
        if (!out) {
            writeJsonError(client_fd, 500, "failed to create temp file");
            return;
        }
        out.write(blob.data(), static_cast<std::streamsize>(blob.size()));
    }

    std::string embedded_config;
    std::string embedded_metadata;
    if (!Solver::read_config_from_file(temp_path, embedded_config, embedded_metadata)) {
        ::unlink(temp_path.c_str());
        writeJsonError(client_fd, 400, "invalid .txs blob");
        return;
    }

    std::string effective_config = config_text.empty() ? embedded_config : config_text;

    json cfg;
    try {
        cfg = json::parse(effective_config);
    } catch (const std::exception& exc) {
        ::unlink(temp_path.c_str());
        writeJsonError(client_fd, 400, std::string("invalid config_text JSON: ") + exc.what());
        return;
    }

    std::string build_error;
    std::unique_ptr<PokerSolver> fresh = buildSolverFromJsonConfig(cfg, last_max_iterations_, mode_, resource_dir_, build_error);
    if (!fresh) {
        ::unlink(temp_path.c_str());
        writeJsonError(client_fd, 400, build_error);
        return;
    }

    std::shared_ptr<Solver> loaded = fresh->get_solver();
    if (!loaded || !loaded->load_solve_from_file(temp_path)) {
        ::unlink(temp_path.c_str());
        writeJsonError(client_fd, 500, "failed to load solve from file");
        return;
    }
    ::unlink(temp_path.c_str());

    std::string board = jsonStringOr(cfg, "board", "");
    int round = 0;
    double exploitability = static_cast<double>(loaded->last_exploitability);

    json response;
    {
        std::lock_guard<std::mutex> guard(mutex_);
        stopSolverThreadLocked();
        solver_ = std::move(fresh);
        has_tree_ = true;
        tree_board_ = board;
        tree_round_ = round;
        tree_config_json_ = effective_config;
        setStateLocked(State::Solved);
    }

    response["status"] = "ok";
    response["board"] = board;
    response["round"] = round;
    response["exploitability"] = exploitability;
    writeResponse(client_fd, 200, response.dump());
}
