// WebServer with arduino-esp32 2.0.x semantics: one client at a time, the
// request is parsed in handleClient(), "Connection: close" after every
// response, POST bodies that are not form-encoded are exposed as arg("plain").
#pragma once
#include <functional>
#include <vector>
#include <utility>
#include "Arduino.h"
#include "WiFiClient.h"
#include "FS.h"

typedef enum { HTTP_ANY, HTTP_GET, HTTP_HEAD, HTTP_POST, HTTP_PUT, HTTP_PATCH, HTTP_DELETE, HTTP_OPTIONS } HTTPMethod;

class WebServer {
public:
    typedef std::function<void(void)> THandlerFunction;
    explicit WebServer(int port = 80);
    ~WebServer();
    void begin();
    void handleClient();
    void on(const String &uri, THandlerFunction handler) { on(uri, HTTP_ANY, handler); }
    void on(const String &uri, HTTPMethod method, THandlerFunction fn);
    void onNotFound(THandlerFunction fn) { notFound_ = fn; }

    String uri() const { return uri_; }
    HTTPMethod method() const { return method_; }
    String arg(const String &name) const;
    String arg(int i) const { return i < (int)args_.size() ? args_[i].second : String(); }
    String argName(int i) const { return i < (int)args_.size() ? args_[i].first : String(); }
    int args() const { return (int)args_.size(); }
    bool hasArg(const String &name) const;
    String header(const String &name) const;

    void sendHeader(const String &name, const String &value, bool first = false);
    void send(int code, const char *content_type = nullptr, const String &content = String());
    void send(int code, const String &content_type, const String &content) { send(code, content_type.c_str(), content); }
    size_t streamFile(fs::File &file, const String &contentType, int code = 200);

private:
    struct Route {
        String uri;
        HTTPMethod method;
        THandlerFunction fn;
    };
    bool readRequest(WiFiClient &c);
    void finish();
    int port_;
    WiFiServer server_;
    std::vector<Route> routes_;
    THandlerFunction notFound_;
    WiFiClient client_;
    String uri_;
    String rawMethod_;
    HTTPMethod method_ = HTTP_GET;
    std::vector<std::pair<String, String>> args_;
    std::vector<std::pair<String, String>> reqHeaders_;
    std::vector<String> respHeaders_;
    bool responded_ = false;
    int status_ = 0;
    unsigned long t0_us_ = 0;
    unsigned long waitFirstByte_us_ = 0;
};
