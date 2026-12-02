// Minimal Arduino String for the PC build of edge_server (API subset that the
// firmware uses, same semantics as arduino-esp32 2.0.x).
#pragma once
#include <string>
#include <cstring>
#include <cstdlib>
#include <cstdint>

class String {
public:
    String() {}
    String(const char *s) : s_(s ? s : "") {}
    String(const std::string &s) : s_(s) {}
    String(const String &o) = default;
    String(String &&o) = default;
    explicit String(char c) : s_(1, c) {}
    explicit String(int v) : s_(std::to_string(v)) {}
    explicit String(unsigned int v) : s_(std::to_string(v)) {}
    explicit String(long v) : s_(std::to_string(v)) {}
    explicit String(unsigned long v) : s_(std::to_string(v)) {}
    String &operator=(const String &o) = default;
    String &operator=(String &&o) = default;
    String &operator=(const char *s) { s_ = s ? s : ""; return *this; }

    unsigned int length() const { return (unsigned int)s_.size(); }
    bool isEmpty() const { return s_.empty(); }
    const char *c_str() const { return s_.c_str(); }
    char operator[](unsigned int i) const { return i < s_.size() ? s_[i] : 0; }
    char &operator[](unsigned int i) { return s_[i]; }
    char charAt(unsigned int i) const { return (*this)[i]; }

    String substring(unsigned int from) const { return from >= s_.size() ? String() : String(s_.substr(from)); }
    String substring(unsigned int from, unsigned int to) const
    {
        if (from > to) std::swap(from, to);
        if (from >= s_.size()) return String();
        if (to > s_.size()) to = (unsigned int)s_.size();
        return String(s_.substr(from, to - from));
    }
    int indexOf(char c, unsigned int from = 0) const { auto p = s_.find(c, from); return p == std::string::npos ? -1 : (int)p; }
    int indexOf(const String &t, unsigned int from = 0) const { auto p = s_.find(t.s_, from); return p == std::string::npos ? -1 : (int)p; }
    int indexOf(const char *t, unsigned int from = 0) const { auto p = s_.find(t, from); return p == std::string::npos ? -1 : (int)p; }
    int lastIndexOf(char c) const { auto p = s_.rfind(c); return p == std::string::npos ? -1 : (int)p; }
    bool startsWith(const String &p) const { return s_.compare(0, p.s_.size(), p.s_) == 0 && s_.size() >= p.s_.size(); }
    bool endsWith(const String &p) const { return s_.size() >= p.s_.size() && s_.compare(s_.size() - p.s_.size(), p.s_.size(), p.s_) == 0; }
    void trim()
    {
        size_t a = 0, b = s_.size();
        while (a < b && isspace((unsigned char)s_[a])) a++;
        while (b > a && isspace((unsigned char)s_[b - 1])) b--;
        s_ = s_.substr(a, b - a);
    }
    void toLowerCase() { for (auto &c : s_) c = (char)tolower((unsigned char)c); }
    long toInt() const { return strtol(s_.c_str(), nullptr, 10); }
    bool equals(const String &o) const { return s_ == o.s_; }

    String &operator+=(const String &o) { s_ += o.s_; return *this; }
    String &operator+=(const char *o) { s_ += o; return *this; }
    String &operator+=(char c) { s_ += c; return *this; }
    bool concat(const String &o) { s_ += o.s_; return true; }

    bool operator==(const String &o) const { return s_ == o.s_; }
    bool operator==(const char *o) const { return s_ == (o ? o : ""); }
    bool operator!=(const String &o) const { return s_ != o.s_; }
    bool operator!=(const char *o) const { return !(*this == o); }
    bool operator<(const String &o) const { return s_ < o.s_; }

    const std::string &str() const { return s_; }

private:
    std::string s_;
};

inline String operator+(const String &a, const String &b) { return String(a.str() + b.str()); }
inline String operator+(const String &a, const char *b) { return String(a.str() + b); }
inline String operator+(const char *a, const String &b) { return String(std::string(a) + b.str()); }
inline String operator+(const String &a, char b) { return String(a.str() + b); }
