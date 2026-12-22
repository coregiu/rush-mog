// WiFiClient / WiFiServer / WebServer on Winsock for esp32_sim.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>

#include <algorithm>
#include <cstdio>
#include <memory>
#include <string>

#include "WebServer.h"
#include "WiFiClient.h"
#include "sim_link.h"

struct SimSocket {
    SOCKET fd = INVALID_SOCKET;
    bool closed = false;
    ~SimSocket()
    {
        if (fd != INVALID_SOCKET) closesocket(fd);
    }
};

// ------------------------------------------------------------ WiFiClient
int WiFiClient::available()
{
    if (!s_ || s_->closed) return 0;
    u_long n = 0;
    if (ioctlsocket(s_->fd, FIONREAD, &n) != 0) return 0;
    return (int)n;
}
int WiFiClient::read()
{
    uint8_t c;
    return read(&c, 1) == 1 ? c : -1;
}
int WiFiClient::read(uint8_t *buf, size_t n)
{
    int avail = available();
    if (avail <= 0) return -1;
    int r = recv(s_->fd, (char *)buf, (int)std::min<size_t>(n, (size_t)avail), 0);
    return r > 0 ? r : -1;
}
size_t WiFiClient::write(const uint8_t *buf, size_t n)
{
    if (!s_ || s_->closed) return 0;
    size_t off = 0;
    while (off < n) {
        int r = send(s_->fd, (const char *)buf + off, (int)std::min<size_t>(n - off, 1436 * 4), 0);
        if (r <= 0) break;
        off += (size_t)r;
    }
    return off;
}
uint8_t WiFiClient::connected()
{
    if (!s_ || s_->closed) return 0;
    if (available() > 0) return 1;
    fd_set rs;
    FD_ZERO(&rs);
    FD_SET(s_->fd, &rs);
    timeval tv{0, 0};
    int r = select(0, &rs, nullptr, nullptr, &tv);
    if (r == 0) return 1; // nothing pending, still open
    if (r < 0) return 0;
    char c;
    int p = recv(s_->fd, &c, 1, MSG_PEEK);
    return p > 0 ? 1 : 0; // 0 = orderly close, <0 = reset
}
void WiFiClient::stop()
{
    if (!s_) return;
    if (!s_->closed && s_->fd != INVALID_SOCKET) {
        shutdown(s_->fd, SD_SEND);
        closesocket(s_->fd);
        s_->fd = INVALID_SOCKET;
    }
    s_->closed = true;
}
int WiFiClient::setNoDelay(bool nodelay)
{
    if (!s_ || s_->closed) return -1;
    BOOL v = nodelay ? TRUE : FALSE;
    return setsockopt(s_->fd, IPPROTO_TCP, TCP_NODELAY, (const char *)&v, sizeof v);
}
WiFiClient::operator bool() const { return s_ && !s_->closed && s_->fd != INVALID_SOCKET; }

// ------------------------------------------------------------ WiFiServer
WiFiServer::WiFiServer(uint16_t port) : port_(port) {}
WiFiServer::~WiFiServer()
{
    if (listen_ != ~(uintptr_t)0) closesocket((SOCKET)listen_);
}
void WiFiServer::begin()
{
    int port = sim_map_port(port_);
    for (int attempt = 0;; attempt++) {
        SOCKET s = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
        BOOL excl = TRUE;
        setsockopt(s, SOL_SOCKET, SO_EXCLUSIVEADDRUSE, (const char *)&excl, sizeof excl);
        sockaddr_in a{};
        a.sin_family = AF_INET;
        a.sin_port = htons((u_short)port);
        inet_pton(AF_INET, g_sim.bind_addr.c_str(), &a.sin_addr);
        if (bind(s, (sockaddr *)&a, sizeof a) == 0 && listen(s, 8) == 0) { // lwIP backlog is small
            u_long nb = 1;
            ioctlsocket(s, FIONBIO, &nb);
            listen_ = (uintptr_t)s;
            sim_log("listening on %s:%d (firmware port %u)", g_sim.bind_addr.c_str(), port, port_);
            return;
        }
        int err = WSAGetLastError();
        closesocket(s);
        if (attempt % 10 == 0) sim_log("cannot listen on port %d (WSA %d), retrying", port, err);
        Sleep(500);
    }
}
WiFiClient WiFiServer::available()
{
    if (listen_ == ~(uintptr_t)0) return WiFiClient();
    SOCKET c = ::accept((SOCKET)listen_, nullptr, nullptr);
    if (c == INVALID_SOCKET) return WiFiClient();
    u_long nb = 0;
    ioctlsocket(c, FIONBIO, &nb);
    DWORD to = 5000; // lwIP send timeout order of magnitude
    setsockopt(c, SOL_SOCKET, SO_SNDTIMEO, (const char *)&to, sizeof to);
    auto s = std::make_shared<SimSocket>();
    s->fd = c;
    return WiFiClient(s);
}

// ------------------------------------------------------------- WebServer
static const char *reason(int code)
{
    switch (code) {
    case 200: return "OK";
    case 204: return "No Content";
    case 302: return "Found";
    case 400: return "Bad Request";
    case 404: return "Not Found";
    case 405: return "Method Not Allowed";
    case 500: return "Internal Server Error";
    case 503: return "Service Unavailable";
    default: return "";
    }
}

static String url_decode(const std::string &s)
{
    std::string o;
    for (size_t i = 0; i < s.size(); i++) {
        if (s[i] == '+') o.push_back(' ');
        else if (s[i] == '%' && i + 2 < s.size()) {
            o.push_back((char)strtol(s.substr(i + 1, 2).c_str(), nullptr, 16));
            i += 2;
        } else o.push_back(s[i]);
    }
    return String(o);
}

static void parse_args(const std::string &q, std::vector<std::pair<String, String>> &out)
{
    size_t p = 0;
    while (p <= q.size() && !q.empty()) {
        size_t amp = q.find('&', p);
        std::string kv = q.substr(p, amp == std::string::npos ? std::string::npos : amp - p);
        if (!kv.empty()) {
            size_t eq = kv.find('=');
            if (eq == std::string::npos) out.push_back({url_decode(kv), String()});
            else out.push_back({url_decode(kv.substr(0, eq)), url_decode(kv.substr(eq + 1))});
        }
        if (amp == std::string::npos) break;
        p = amp + 1;
    }
}

WebServer::WebServer(int port) : port_(port), server_((uint16_t)port) {}
WebServer::~WebServer() {}
void WebServer::begin() { server_.begin(); }
void WebServer::on(const String &uri, HTTPMethod method, THandlerFunction fn) { routes_.push_back({uri, method, fn}); }

String WebServer::arg(const String &name) const
{
    for (auto &kv : args_)
        if (kv.first == name) return kv.second;
    return String();
}
bool WebServer::hasArg(const String &name) const
{
    for (auto &kv : args_)
        if (kv.first == name) return true;
    return false;
}
String WebServer::header(const String &name) const
{
    std::string n = name.str();
    std::transform(n.begin(), n.end(), n.begin(), ::tolower);
    for (auto &kv : reqHeaders_) {
        std::string k = kv.first.str();
        std::transform(k.begin(), k.end(), k.begin(), ::tolower);
        if (k == n) return kv.second;
    }
    return String();
}

bool WebServer::readRequest(WiFiClient &c)
{
    std::string head;
    uint64_t start = sim_now_us();
    bool first = true;
    // HTTP_MAX_DATA_WAIT = 5000 ms in arduino-esp32
    while (head.find("\r\n\r\n") == std::string::npos) {
        int ch = c.read();
        if (ch < 0) {
            if (!c.connected() || sim_now_us() - start > 5000000) {
                sim_link_sendf("SIMLOG %llu webserver: connection closed/idle for %llu ms without a request\n",
                               (unsigned long long)sim_now_us(), (unsigned long long)((sim_now_us() - start) / 1000));
                return false;
            }
            Sleep(1);
            continue;
        }
        if (first) { first = false; waitFirstByte_us_ = (unsigned long)(sim_now_us() - start); }
        head.push_back((char)ch);
        if (head.size() > 8192) return false;
    }
    size_t eol = head.find("\r\n");
    std::string reqline = head.substr(0, eol);
    size_t sp1 = reqline.find(' '), sp2 = reqline.rfind(' ');
    if (sp1 == std::string::npos || sp2 == sp1) return false;
    std::string m = reqline.substr(0, sp1);
    std::string target = reqline.substr(sp1 + 1, sp2 - sp1 - 1);
    rawMethod_ = String(m);
    method_ = m == "GET" ? HTTP_GET : m == "POST" ? HTTP_POST : m == "HEAD" ? HTTP_HEAD : m == "PUT" ? HTTP_PUT
            : m == "DELETE" ? HTTP_DELETE : m == "OPTIONS" ? HTTP_OPTIONS : m == "PATCH" ? HTTP_PATCH : HTTP_GET;
    args_.clear();
    reqHeaders_.clear();
    size_t q = target.find('?');
    uri_ = url_decode(target.substr(0, q));
    if (q != std::string::npos) parse_args(target.substr(q + 1), args_);
    size_t p = eol + 2;
    size_t clen = 0;
    std::string ctype;
    while (p < head.size()) {
        size_t e = head.find("\r\n", p);
        if (e == std::string::npos || e == p) break;
        std::string h = head.substr(p, e - p);
        size_t colon = h.find(':');
        if (colon != std::string::npos) {
            std::string k = h.substr(0, colon), v = h.substr(colon + 1);
            while (!v.empty() && v[0] == ' ') v.erase(0, 1);
            reqHeaders_.push_back({String(k), String(v)});
            std::string kl = k;
            std::transform(kl.begin(), kl.end(), kl.begin(), ::tolower);
            if (kl == "content-length") clen = (size_t)strtoul(v.c_str(), nullptr, 10);
            if (kl == "content-type") ctype = v;
        }
        p = e + 2;
    }
    if (clen > 0) {
        std::string body;
        start = sim_now_us();
        while (body.size() < clen) {
            uint8_t buf[1024];
            int r = c.read(buf, std::min<size_t>(sizeof buf, clen - body.size()));
            if (r <= 0) {
                if (!c.connected() || sim_now_us() - start > 5000000) return false;
                Sleep(1);
                continue;
            }
            body.append((const char *)buf, (size_t)r);
        }
        if (ctype.rfind("application/x-www-form-urlencoded", 0) == 0) {
            parse_args(body, args_);
        } else {
            args_.push_back({String("plain"), String(body)});
        }
    }
    return true;
}

void WebServer::handleClient()
{
    WiFiClient c = server_.available();
    if (!c) return;
    t0_us_ = (unsigned long)sim_now_us();
    client_ = c;
    waitFirstByte_us_ = 0;
    responded_ = false;
    status_ = 0;
    respHeaders_.clear();
    if (!readRequest(client_)) {
        client_.stop();
        client_ = WiFiClient();
        return;
    }
    THandlerFunction fn;
    for (auto &r : routes_) {
        if (r.uri == uri_ && (r.method == HTTP_ANY || r.method == method_)) {
            fn = r.fn;
            break;
        }
    }
    if (fn) fn();
    else if (notFound_) notFound_();
    else send(404, "text/plain", String("Not found: ") + uri_);
    finish();
}

void WebServer::finish()
{
    sim_link_sendf("HTTP %llu %s %s %d %llu %lu\n", (unsigned long long)sim_now_us(), rawMethod_.c_str(), uri_.c_str(),
                   status_, (unsigned long long)(sim_now_us() - t0_us_), waitFirstByte_us_);
    client_.stop();
    client_ = WiFiClient();
}

void WebServer::sendHeader(const String &name, const String &value, bool first)
{
    String h = name + ": " + value + "\r\n";
    if (first) respHeaders_.insert(respHeaders_.begin(), h);
    else respHeaders_.push_back(h);
}

void WebServer::send(int code, const char *content_type, const String &content)
{
    std::string r = "HTTP/1.1 " + std::to_string(code) + " " + reason(code) + "\r\n";
    r += "Content-Type: " + std::string(content_type ? content_type : "text/html") + "\r\n";
    r += "Content-Length: " + std::to_string(content.length()) + "\r\n";
    for (auto &h : respHeaders_) r += h.str();
    r += "Connection: close\r\n\r\n";
    r += content.str();
    client_.write((const uint8_t *)r.data(), r.size());
    responded_ = true;
    status_ = code;
}

size_t WebServer::streamFile(fs::File &file, const String &contentType, int code)
{
    std::string r = "HTTP/1.1 " + std::to_string(code) + " " + reason(code) + "\r\n";
    r += "Content-Type: " + contentType.str() + "\r\n";
    r += "Content-Length: " + std::to_string(file.size()) + "\r\n";
    for (auto &h : respHeaders_) r += h.str();
    r += "Connection: close\r\n\r\n";
    client_.write((const uint8_t *)r.data(), r.size());
    size_t total = 0;
    uint8_t buf[8192];
    for (;;) {
        size_t n = file.read(buf, sizeof buf);
        if (n == 0) break;
        size_t w = client_.write(buf, n);
        total += w;
        if (w < n) break;
    }
    responded_ = true;
    status_ = code;
    return total;
}
