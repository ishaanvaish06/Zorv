#pragma once

#include <cstdint>
#include <map>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace crdt {

using MapStateVector = std::map<uint64_t, uint64_t>;

struct MapEntry {
    std::string key;
    std::string value;
    uint64_t timestamp = 0;
    uint64_t client_id = 0;
    bool deleted = false;

    bool operator==(const MapEntry&) const = default;
};

class ZorvMap {
public:
    explicit ZorvMap(uint64_t client_id = 1) : client_id_(client_id) {}

    uint64_t client_id() const {
        return client_id_;
    }

    MapEntry set(std::string_view key, std::string_view value) {
        ++clock_;
        MapEntry entry{
            std::string(key),
            std::string(value),
            clock_,
            client_id_,
            false,
        };
        entries_[entry.key] = entry;
        record_client_timestamp(client_id_, clock_);
        return entry;
    }

    MapEntry erase(std::string_view key) {
        ++clock_;
        MapEntry entry{
            std::string(key),
            std::string{},
            clock_,
            client_id_,
            true,
        };
        entries_[entry.key] = entry;
        record_client_timestamp(client_id_, clock_);
        return entry;
    }

    std::vector<MapEntry> clear() {
        std::vector<MapEntry> removed;
        for (auto& [k, e] : entries_) {
            if (!e.deleted) {
                ++clock_;
                e.value.clear();
                e.timestamp = clock_;
                e.client_id = client_id_;
                e.deleted = true;
                record_client_timestamp(client_id_, clock_);
                removed.push_back(e);
            }
        }
        return removed;
    }

    static bool supersedes(const MapEntry& candidate, const MapEntry& current) {
        if (candidate.timestamp != current.timestamp) {
            return candidate.timestamp > current.timestamp;
        }
        if (candidate.client_id != current.client_id) {
            return candidate.client_id > current.client_id;
        }
        if (candidate.deleted != current.deleted) {
            return candidate.deleted;
        }
        return candidate.value > current.value;
    }

    bool integrate(const MapEntry& remote) {
        if (remote.timestamp > clock_) {
            clock_ = remote.timestamp;
        }
        record_client_timestamp(remote.client_id, remote.timestamp);
        auto it = entries_.find(remote.key);
        if (it == entries_.end()) {
            entries_.emplace(remote.key, remote);
            return true;
        }
        if (supersedes(remote, it->second)) {
            it->second = remote;
            return true;
        }
        return false;
    }

    size_t merge(const ZorvMap& other) {
        size_t applied = 0;
        for (const auto& [k, entry] : other.entries_) {
            (void)k;
            if (integrate(entry)) {
                ++applied;
            }
        }
        return applied;
    }

    std::optional<std::string> get(std::string_view key) const {
        auto it = entries_.find(std::string(key));
        if (it == entries_.end() || it->second.deleted) {
            return std::nullopt;
        }
        return it->second.value;
    }

    bool has(std::string_view key) const {
        auto it = entries_.find(std::string(key));
        return it != entries_.end() && !it->second.deleted;
    }

    size_t size() const {
        size_t count = 0;
        for (const auto& [k, e] : entries_) {
            (void)k;
            if (!e.deleted) {
                ++count;
            }
        }
        return count;
    }

    bool empty() const {
        return size() == 0;
    }

    size_t tombstone_count() const {
        size_t count = 0;
        for (const auto& [k, e] : entries_) {
            (void)k;
            if (e.deleted) {
                ++count;
            }
        }
        return count;
    }

    std::vector<std::string> keys() const {
        std::vector<std::string> out;
        for (const auto& [k, e] : entries_) {
            if (!e.deleted) {
                out.push_back(k);
            }
        }
        return out;
    }

    std::map<std::string, std::string> active_entries() const {
        std::map<std::string, std::string> out;
        for (const auto& [k, e] : entries_) {
            if (!e.deleted) {
                out.emplace(k, e.value);
            }
        }
        return out;
    }

    std::vector<MapEntry> all_entries() const {
        std::vector<MapEntry> out;
        out.reserve(entries_.size());
        for (const auto& [k, e] : entries_) {
            (void)k;
            out.push_back(e);
        }
        return out;
    }

    const MapStateVector& state_vector() const {
        return observed_timestamps_;
    }

    std::vector<MapEntry> diff_entries(const MapStateVector& remote_sv) const {
        std::vector<MapEntry> out;
        for (const auto& [k, e] : entries_) {
            (void)k;
            auto it = remote_sv.find(e.client_id);
            const uint64_t seen = (it == remote_sv.end()) ? 0 : it->second;
            if (e.timestamp > seen) {
                out.push_back(e);
            }
        }
        return out;
    }

    size_t compact_tombstones(uint64_t safe_timestamp) {
        size_t removed = 0;
        for (auto it = entries_.begin(); it != entries_.end();) {
            if (it->second.deleted && it->second.timestamp <= safe_timestamp) {
                it = entries_.erase(it);
                ++removed;
            } else {
                ++it;
            }
        }
        return removed;
    }

    uint64_t clock() const {
        return clock_;
    }

private:
    void record_client_timestamp(uint64_t cid, uint64_t ts) {
        auto& cur = observed_timestamps_[cid];
        if (ts > cur) {
            cur = ts;
        }
    }

    uint64_t client_id_ = 1;
    uint64_t clock_ = 0;
    std::map<std::string, MapEntry> entries_;
    MapStateVector observed_timestamps_;
};

}
