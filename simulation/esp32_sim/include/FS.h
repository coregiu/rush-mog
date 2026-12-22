// Arduino FS over a host directory (LittleFS image dir / SD card dir).
#pragma once
#include <cstdio>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <string>
#include "WString.h"

namespace fs {
class File {
public:
    File() {}
    File(std::shared_ptr<FILE> f, size_t size, String name) : f_(std::move(f)), size_(size), name_(name) {}
    explicit operator bool() const { return (bool)f_; }
    size_t size() const { return size_; }
    int available();
    int read();
    size_t read(uint8_t *buf, size_t n);
    void close() { f_.reset(); }
    const char *name() const { return name_.c_str(); }

private:
    std::shared_ptr<FILE> f_;
    size_t size_ = 0;
    String name_;
};

class FS {
public:
    explicit FS(const char *tag) : tag_(tag) {}
    void sim_set_root(const std::string &root) { root_ = root; }
    const std::string &sim_root() const { return root_; }
    bool exists(const String &path);
    bool exists(const char *path) { return exists(String(path)); }
    File open(const String &path, const char *mode = "r");
    File open(const char *path, const char *mode = "r") { return open(String(path), mode); }

protected:
    bool mounted_ = false;
    std::string tag_;
    std::string root_;
    std::string resolve(const String &path) const;
};
} // namespace fs

using fs::File;
using fs::FS;
