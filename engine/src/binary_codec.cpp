#include "binary_codec.hpp"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <limits>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <vector>

namespace crdt::codec { void write_format_header(std::vector<uint8_t>& out, uint8_t kind, uint8_t version, uint8_t min_reader_version, uint16_t flags) { out.push_back(static_cast<uint8_t>('Z')); out.push_back(kind); out.push_back(version); out.push_back(min_reader_version); out.push_back(static_cast<uint8_t>(flags & 0xFFU)); out.push_back(static_cast<uint8_t>((flags >> 8U) & 0xFFU)); out.push_back(static_cast<uint8_t>(kFormatHeaderSize & 0xFFU)); out.push_back(static_cast<uint8_t>((kFormatHeaderSize >> 8U) & 0xFFU)); } bool parse_format_header(std::span<const uint8_t> data, uint8_t kind, uint8_t supported_version, FormatHeader& header, std::size_t& payload_offset) { if (data.size() < kFormatHeaderSize || data[0] != static_cast<uint8_t>('Z') || data[1] != kind) return false; header.version = data[2]; header.min_reader_version = data[3]; header.flags = static_cast<uint16_t>(data[4] | (static_cast<uint16_t>(data[5]) << 8U)); header.header_len = static_cast<uint16_t>(data[6] | (static_cast<uint16_t>(data[7]) << 8U)); if (header.version == 0 || header.min_reader_version == 0 || header.min_reader_version > supported_version || header.header_len < kFormatHeaderSize || header.header_len > data.size()) return false; payload_offset = header.header_len; return true; }

namespace {

size_t saturating_add(size_t lhs, size_t rhs) {
    const size_t max = std::numeric_limits<size_t>::max();
    return rhs > max - lhs ? max : lhs + rhs;
}

size_t varint_size_u64(uint64_t value) {
    size_t size = 1;
    while (value >= 0x80ULL) {
        value >>= 7U;
        ++size;
    }
    return size;
}

size_t varint_size_u32(uint32_t value) {
    return varint_size_u64(static_cast<uint64_t>(value));
}

size_t item_id_size(ItemId id) {
    return saturating_add(varint_size_u64(id.client_id), varint_size_u32(id.clock));
}

size_t string_size(std::string_view value) {
    return saturating_add(varint_size_u64(static_cast<uint64_t>(value.size())), value.size());
}

size_t operation_size(const Operation& op) {
    size_t size = saturating_add(1, item_id_size(op.id));
    if (op.kind == Operation::Kind::Insert) {
        if (op.left_origin.has_value()) {
            size = saturating_add(size, item_id_size(*op.left_origin));
        }
        if (op.right_origin.has_value()) {
            size = saturating_add(size, item_id_size(*op.right_origin));
        }
        size = saturating_add(size, string_size(op.text));
    } else {
        size = saturating_add(size, varint_size_u32(op.delete_len));
    }
    return size;
}

bool batch_count_fits(uint64_t count, std::span<const uint8_t> input, size_t min_entry_bytes) {
    return count <= input.size() / min_entry_bytes;
}

struct DeleteRecord {
    ItemId id{};
    uint32_t delete_len = 0;
};

bool read_u8(std::span<const uint8_t>& input, uint8_t& out) {
    if (input.empty()) {
        return false;
    }
    out = input.front();
    input = input.subspan(1);
    return true;
}

void write_string(std::vector<uint8_t>& out, std::string_view s) {
    write_varint_u64(out, static_cast<uint64_t>(s.size()));
    const size_t old_size = out.size();
    out.resize(old_size + s.size());
    if (!s.empty()) {
        std::memcpy(out.data() + old_size, s.data(), s.size());
    }
}

bool read_string_view(std::span<const uint8_t>& input, std::string_view& out) {
    uint64_t len = 0;
    if (!read_varint_u64(input, len) || len > input.size()) {
        return false;
    }
    out = std::string_view(reinterpret_cast<const char*>(input.data()), static_cast<size_t>(len));
    input = input.subspan(static_cast<size_t>(len));
    return true;
}

bool read_string(std::span<const uint8_t>& input, std::string& out) {
    std::string_view view;
    if (!read_string_view(input, view)) {
        return false;
    }
    out.assign(view.data(), view.size());
    return true;
}

bool read_container_header(std::span<const uint8_t>& input, ContainerTag expected_tag) {
    uint8_t version = 0;
    uint8_t tag = 0;
    if (!read_u8(input, version) || !read_u8(input, tag)) {
        return false;
    }
    return version == kCodecVersion && tag == static_cast<uint8_t>(expected_tag);
}

void write_item_id(std::vector<uint8_t>& out, ItemId id) {
    write_varint_u64(out, id.client_id);
    write_varint_u32(out, id.clock);
}

bool read_item_id(std::span<const uint8_t>& input, ItemId& out) {
    return read_varint_u64(input, out.client_id) && read_varint_u32(input, out.clock);
}

void write_operation_into(std::vector<uint8_t>& out, const Operation& op) {
    uint8_t flags = static_cast<uint8_t>(op.kind);
    if (op.kind == Operation::Kind::Insert) {
        if (op.left_origin.has_value()) {
            flags |= 0x02U;
        }
        if (op.right_origin.has_value()) {
            flags |= 0x04U;
        }
    }
    out.push_back(flags);
    write_item_id(out, op.id);
    if (op.kind == Operation::Kind::Insert) {
        if (op.left_origin.has_value()) {
            write_item_id(out, *op.left_origin);
        }
        if (op.right_origin.has_value()) {
            write_item_id(out, *op.right_origin);
        }
        write_string(out, op.text);
    } else {
        write_varint_u32(out, op.delete_len);
    }
}

bool read_operation_from(std::span<const uint8_t>& input, Operation& op) {
    uint8_t flags = 0;
    if (!read_u8(input, flags)) {
        return false;
    }
    uint8_t kind_raw = flags & 0x01U;
    if (kind_raw == 0 && (flags & ~0x06U) != 0) {
        return false;
    }
    if (kind_raw != 0 && flags != 0x01U) {
        return false;
    }
    op.kind = kind_raw == 0 ? Operation::Kind::Insert : Operation::Kind::Delete;
    if (!read_item_id(input, op.id)) {
        return false;
    }
    if (op.kind == Operation::Kind::Insert) {
        if ((flags & 0x02U) != 0) {
            op.left_origin = ItemId{};
            if (!read_item_id(input, *op.left_origin)) {
                return false;
            }
        } else {
            op.left_origin.reset();
        }
        if ((flags & 0x04U) != 0) {
            op.right_origin = ItemId{};
            if (!read_item_id(input, *op.right_origin)) {
                return false;
            }
        } else {
            op.right_origin.reset();
        }
        if (!read_string(input, op.text)) {
            return false;
        }
        op.delete_len = 0;
    } else {
        op.left_origin.reset();
        op.right_origin.reset();
        op.text.clear();
        if (!read_varint_u32(input, op.delete_len)) {
            return false;
        }
    }
    return true;
}

}

void write_varint_u64(std::vector<uint8_t>& out, uint64_t value) {
    while (value >= 0x80ULL) {
        out.push_back(static_cast<uint8_t>((value & 0x7FULL) | 0x80ULL));
        value >>= 7U;
    }
    out.push_back(static_cast<uint8_t>(value));
}

void write_varint_u32(std::vector<uint8_t>& out, uint32_t value) {
    write_varint_u64(out, static_cast<uint64_t>(value));
}

bool read_varint_u64(std::span<const uint8_t>& input, uint64_t& out) {
    if (input.empty()) {
        return false;
    }

    const uint8_t first = input.front();
    if (first < 0x80U) {
        out = first;
        input = input.subspan(1);
        return true;
    }

    uint64_t result = static_cast<uint64_t>(first & 0x7FU);
    uint32_t shift = 7;
    size_t consumed = 1;
    for (size_t i = 1; i < 10; ++i) {
        if (consumed >= input.size()) {
            input = input.subspan(consumed);
            return false;
        }
        const uint8_t byte = input[consumed];
        ++consumed;
        if (i == 9 && (byte & 0xFEU) != 0) {
            input = input.subspan(consumed);
            return false;
        }
        result |= static_cast<uint64_t>(byte & 0x7FU) << shift;
        if ((byte & 0x80U) == 0) {
            out = result;
            input = input.subspan(consumed);
            return true;
        }
        shift += 7U;
    }
    return false;
}

bool read_varint_u32(std::span<const uint8_t>& input, uint32_t& out) {
    uint64_t v = 0;
    if (!read_varint_u64(input, v)) {
        return false;
    }
    if (v > std::numeric_limits<uint32_t>::max()) {
        return false;
    }
    out = static_cast<uint32_t>(v);
    return true;
}

std::vector<uint8_t> encode_state_vector(const StateVector& sv) {
    size_t capacity = varint_size_u64(static_cast<uint64_t>(sv.size()));
    for (const auto& [cid, clock] : sv.entries()) {
        capacity = saturating_add(capacity, varint_size_u64(cid));
        capacity = saturating_add(capacity, varint_size_u32(clock));
    }
    std::vector<uint8_t> out;
    out.reserve(capacity);
    write_varint_u64(out, static_cast<uint64_t>(sv.size()));
    for (const auto& [cid, clock] : sv.entries()) {
        write_varint_u64(out, cid);
        write_varint_u32(out, clock);
    }
    return out;
}

std::optional<StateVector> decode_state_vector(std::span<const uint8_t> data) {
    uint64_t count = 0;
    if (!read_varint_u64(data, count) || !batch_count_fits(count, data, 2)) {
        return std::nullopt;
    }
    StateVector sv;
    for (uint64_t i = 0; i < count; ++i) {
        uint64_t cid = 0;
        uint32_t clock = 0;
        if (!read_varint_u64(data, cid) || !read_varint_u32(data, clock)) {
            return std::nullopt;
        }
        sv.update(cid, clock);
    }
    if (!data.empty()) {
        return std::nullopt;
    }
    return sv;
}

std::vector<uint8_t> encode_operation(const Operation& op) {
    std::vector<uint8_t> out;
    out.reserve(operation_size(op));
    write_operation_into(out, op);
    return out;
}

std::optional<Operation> decode_operation(std::span<const uint8_t> data) {
    Operation op;
    if (!read_operation_from(data, op) || !data.empty()) {
        return std::nullopt;
    }
    return op;
}

namespace {

uint64_t zigzag_encode_i64(int64_t value) {
    return (static_cast<uint64_t>(value) << 1U) ^ static_cast<uint64_t>(value >> 63);
}

int64_t zigzag_decode_i64(uint64_t value) {
    return static_cast<int64_t>((value >> 1U) ^ (~(value & 1ULL) + 1ULL));
}

uint32_t find_client_index(const std::vector<uint64_t>& clients, uint64_t cid) {
    auto it = std::lower_bound(clients.begin(), clients.end(), cid);
    return static_cast<uint32_t>(it - clients.begin());
}

struct GroupSpan {
    uint64_t client_id = 0;
    size_t begin = 0;
    size_t end = 0;
};

bool apply_legacy_delta(YataDoc& doc, std::span<const uint8_t> data, uint32_t* integrated_count) {
    uint64_t insert_count = 0;
    if (!read_varint_u64(data, insert_count)) {
        return false;
    }
    if (!batch_count_fits(insert_count, data, 4)) {
        return false;
    }
    std::vector<Operation> inserts;
    inserts.reserve(static_cast<size_t>(insert_count));
    for (uint64_t i = 0; i < insert_count; ++i) {
        inserts.emplace_back();
        Operation& op = inserts.back();
        if (!read_operation_from(data, op) || op.kind != Operation::Kind::Insert) {
            return false;
        }
    }

    uint64_t delete_count = 0;
    if (!read_varint_u64(data, delete_count)) {
        return false;
    }
    if (!batch_count_fits(delete_count, data, 3)) {
        return false;
    }
    std::vector<DeleteRecord> deletes;
    deletes.reserve(static_cast<size_t>(delete_count));
    for (uint64_t i = 0; i < delete_count; ++i) {
        deletes.emplace_back();
        DeleteRecord& del = deletes.back();
        if (!read_varint_u64(data, del.id.client_id) ||
            !read_varint_u32(data, del.id.clock) ||
            !read_varint_u32(data, del.delete_len)) {
            return false;
        }
    }

    if (!data.empty()) {
        return false;
    }

    uint32_t integrated = 0;
    for (const auto& op : inserts) {
        if (doc.integrate(op)) {
            ++integrated;
        }
    }
    for (const auto& del : deletes) {
        Operation op;
        op.kind = Operation::Kind::Delete;
        op.id = del.id;
        op.delete_len = del.delete_len;
        if (doc.integrate(op)) {
            ++integrated;
        }
    }
    if (integrated_count != nullptr) {
        *integrated_count = integrated;
    }
    return true;
}

bool apply_compact_delta(YataDoc& doc, std::span<const uint8_t> data, uint32_t* integrated_count) {
    if (!read_container_header(data, ContainerTag::DocDelta)) {
        return false;
    }

    uint64_t client_count = 0;
    if (!read_varint_u64(data, client_count) || !batch_count_fits(client_count, data, 1)) {
        return false;
    }
    std::vector<uint64_t> clients;
    clients.reserve(static_cast<size_t>(client_count));
    for (uint64_t i = 0; i < client_count; ++i) {
        uint64_t v = 0;
        if (!read_varint_u64(data, v)) {
            return false;
        }
        if (i == 0) {
            clients.push_back(v);
        } else {
            if (v == 0 || v > std::numeric_limits<uint64_t>::max() - clients.back()) {
                return false;
            }
            clients.push_back(clients.back() + v);
        }
    }

    uint64_t insert_group_count = 0;
    if (!read_varint_u64(data, insert_group_count) || !batch_count_fits(insert_group_count, data, 4)) {
        return false;
    }
    std::vector<Operation> inserts;
    for (uint64_t g = 0; g < insert_group_count; ++g) {
        uint32_t client_idx = 0;
        uint64_t op_count = 0;
        uint32_t base_clock = 0;
        if (!read_varint_u32(data, client_idx) ||
            client_idx >= clients.size() ||
            !read_varint_u64(data, op_count) ||
            op_count == 0 ||
            !batch_count_fits(op_count, data, 2) ||
            !read_varint_u32(data, base_clock)) {
            return false;
        }
        const uint64_t cid = clients[client_idx];
        uint32_t expected_clock = base_clock;
        std::optional<ItemId> prev_end_id;
        inserts.reserve(inserts.size() + static_cast<size_t>(op_count));
        for (uint64_t i = 0; i < op_count; ++i) {
            uint8_t flags = 0;
            if (!read_u8(data, flags) || (flags & ~0x37U) != 0) {
                return false;
            }
            const uint8_t left_mode = flags & 0x06U;
            const uint8_t right_mode = flags & 0x30U;
            if (right_mode == 0x30U) {
                return false;
            }

            uint32_t clock = expected_clock;
            if ((flags & 0x01U) != 0) {
                uint32_t gap = 0;
                if (!read_varint_u32(data, gap) ||
                    gap > std::numeric_limits<uint32_t>::max() - expected_clock) {
                    return false;
                }
                clock = expected_clock + gap;
            }

            inserts.emplace_back();
            Operation& op = inserts.back();
            op.kind = Operation::Kind::Insert;
            op.id = ItemId{cid, clock};

            if (left_mode == 0x02U) {
                if (!prev_end_id.has_value()) {
                    return false;
                }
                op.left_origin = *prev_end_id;
            } else if (left_mode == 0x04U) {
                uint64_t encoded_delta = 0;
                if (!read_varint_u64(data, encoded_delta)) {
                    return false;
                }
                const int64_t target = static_cast<int64_t>(clock) + zigzag_decode_i64(encoded_delta);
                if (target < 0 || target > static_cast<int64_t>(std::numeric_limits<uint32_t>::max())) {
                    return false;
                }
                op.left_origin = ItemId{cid, static_cast<uint32_t>(target)};
            } else if (left_mode == 0x06U) {
                uint32_t left_cid_idx = 0;
                uint32_t left_clock = 0;
                if (!read_varint_u32(data, left_cid_idx) ||
                    left_cid_idx >= clients.size() ||
                    !read_varint_u32(data, left_clock)) {
                    return false;
                }
                op.left_origin = ItemId{clients[left_cid_idx], left_clock};
            }

            if (right_mode == 0x10U) {
                uint64_t encoded_delta = 0;
                if (!read_varint_u64(data, encoded_delta)) {
                    return false;
                }
                const int64_t target = static_cast<int64_t>(clock) + zigzag_decode_i64(encoded_delta);
                if (target < 0 || target > static_cast<int64_t>(std::numeric_limits<uint32_t>::max())) {
                    return false;
                }
                op.right_origin = ItemId{cid, static_cast<uint32_t>(target)};
            } else if (right_mode == 0x20U) {
                uint32_t right_cid_idx = 0;
                uint32_t right_clock = 0;
                if (!read_varint_u32(data, right_cid_idx) ||
                    right_cid_idx >= clients.size() ||
                    !read_varint_u32(data, right_clock)) {
                    return false;
                }
                op.right_origin = ItemId{clients[right_cid_idx], right_clock};
            }

            if (!read_string(data, op.text)) {
                return false;
            }
            op.delete_len = 0;

            if (!op.text.empty() &&
                op.text.size() <= static_cast<size_t>(std::numeric_limits<uint32_t>::max() - clock)) {
                const uint32_t text_len = static_cast<uint32_t>(op.text.size());
                prev_end_id = ItemId{cid, clock + text_len - 1};
                expected_clock = clock + text_len;
            } else {
                prev_end_id.reset();
                expected_clock = clock;
            }
        }
    }

    uint64_t delete_group_count = 0;
    if (!read_varint_u64(data, delete_group_count) || !batch_count_fits(delete_group_count, data, 4)) {
        return false;
    }
    std::vector<DeleteRecord> deletes;
    for (uint64_t g = 0; g < delete_group_count; ++g) {
        uint32_t client_idx = 0;
        uint64_t del_count = 0;
        if (!read_varint_u32(data, client_idx) ||
            client_idx >= clients.size() ||
            !read_varint_u64(data, del_count) ||
            del_count == 0 ||
            !batch_count_fits(del_count, data, 2)) {
            return false;
        }
        const uint64_t cid = clients[client_idx];
        uint32_t prev_end = 0;
        deletes.reserve(deletes.size() + static_cast<size_t>(del_count));
        for (uint64_t i = 0; i < del_count; ++i) {
            uint32_t clock_or_gap = 0;
            uint32_t del_len = 0;
            if (!read_varint_u32(data, clock_or_gap) || !read_varint_u32(data, del_len)) {
                return false;
            }
            uint32_t clock = clock_or_gap;
            if (i > 0) {
                if (clock_or_gap > std::numeric_limits<uint32_t>::max() - prev_end) {
                    return false;
                }
                clock = prev_end + clock_or_gap;
            }
            if (del_len > std::numeric_limits<uint32_t>::max() - clock) {
                return false;
            }
            deletes.push_back(DeleteRecord{ItemId{cid, clock}, del_len});
            prev_end = clock + del_len;
        }
    }

    if (!data.empty()) {
        return false;
    }

    uint32_t integrated = 0;
    for (const auto& op : inserts) {
        if (doc.integrate(op)) {
            ++integrated;
        }
    }
    for (const auto& del : deletes) {
        Operation op;
        op.kind = Operation::Kind::Delete;
        op.id = del.id;
        op.delete_len = del.delete_len;
        if (doc.integrate(op)) {
            ++integrated;
        }
    }
    if (integrated_count != nullptr) {
        *integrated_count = integrated;
    }
    return true;
}

}

std::vector<uint8_t> encode_delta(const YataDoc& doc, const StateVector& remote_sv) {
    std::vector<Operation> inserts = doc.collect_missing_inserts(remote_sv);
    std::vector<Operation> deletes = doc.collect_deletes();

    std::vector<uint64_t> clients;
    clients.reserve(inserts.size() + deletes.size());
    for (const auto& op : inserts) {
        clients.push_back(op.id.client_id);
        if (op.left_origin.has_value()) {
            clients.push_back(op.left_origin->client_id);
        }
        if (op.right_origin.has_value()) {
            clients.push_back(op.right_origin->client_id);
        }
    }
    for (const auto& del : deletes) {
        clients.push_back(del.id.client_id);
    }
    std::sort(clients.begin(), clients.end());
    clients.erase(std::unique(clients.begin(), clients.end()), clients.end());

    std::vector<GroupSpan> insert_groups;
    for (size_t i = 0; i < inserts.size();) {
        const uint64_t cid = inserts[i].id.client_id;
        size_t j = i;
        uint32_t expected_clock = inserts[i].id.clock;
        while (j < inserts.size() &&
               inserts[j].id.client_id == cid &&
               inserts[j].id.clock >= expected_clock) {
            const auto& op = inserts[j];
            if (!op.text.empty() &&
                op.text.size() <= static_cast<size_t>(std::numeric_limits<uint32_t>::max() - op.id.clock)) {
                expected_clock = op.id.clock + static_cast<uint32_t>(op.text.size());
            } else {
                expected_clock = op.id.clock;
            }
            ++j;
        }
        insert_groups.push_back(GroupSpan{cid, i, j});
        i = j;
    }

    std::vector<GroupSpan> delete_groups;
    for (size_t i = 0; i < deletes.size();) {
        const uint64_t cid = deletes[i].id.client_id;
        size_t j = i;
        uint32_t prev_end = 0;
        while (j < deletes.size() &&
               deletes[j].id.client_id == cid &&
               (j == i || deletes[j].id.clock >= prev_end) &&
               deletes[j].delete_len <= std::numeric_limits<uint32_t>::max() - deletes[j].id.clock) {
            prev_end = deletes[j].id.clock + deletes[j].delete_len;
            ++j;
        }
        if (j == i) {
            ++j;
        }
        delete_groups.push_back(GroupSpan{cid, i, j});
        i = j;
    }

    std::vector<uint8_t> out;
    out.reserve(saturating_add(16, saturating_add(inserts.size() * 8, deletes.size() * 4))); write_format_header(out, static_cast<uint8_t>('D'), kDeltaVersion, kDeltaMinReaderVersion);
    out.push_back(kCodecVersion);
    out.push_back(static_cast<uint8_t>(ContainerTag::DocDelta));

    write_varint_u64(out, static_cast<uint64_t>(clients.size()));
    for (size_t i = 0; i < clients.size(); ++i) {
        write_varint_u64(out, i == 0 ? clients[0] : clients[i] - clients[i - 1]);
    }

    write_varint_u64(out, static_cast<uint64_t>(insert_groups.size()));
    for (const auto& group : insert_groups) {
        write_varint_u32(out, find_client_index(clients, group.client_id));
        write_varint_u64(out, static_cast<uint64_t>(group.end - group.begin));
        uint32_t expected_clock = inserts[group.begin].id.clock;
        write_varint_u32(out, expected_clock);
        std::optional<ItemId> prev_end_id;
        for (size_t idx = group.begin; idx < group.end; ++idx) {
            const Operation& op = inserts[idx];
            uint8_t flags = 0;
            const bool has_clock_gap = op.id.clock != expected_clock;
            if (has_clock_gap) {
                flags |= 0x01U;
            }
            if (op.left_origin.has_value()) {
                if (prev_end_id.has_value() && *op.left_origin == *prev_end_id) {
                    flags |= 0x02U;
                } else if (op.left_origin->client_id == group.client_id) {
                    flags |= 0x04U;
                } else {
                    flags |= 0x06U;
                }
            }
            if (op.right_origin.has_value()) {
                if (op.right_origin->client_id == group.client_id) {
                    flags |= 0x10U;
                } else {
                    flags |= 0x20U;
                }
            }
            out.push_back(flags);
            if (has_clock_gap) {
                write_varint_u32(out, op.id.clock - expected_clock);
            }
            if ((flags & 0x06U) == 0x04U) {
                const int64_t delta = static_cast<int64_t>(op.left_origin->clock) - static_cast<int64_t>(op.id.clock);
                write_varint_u64(out, zigzag_encode_i64(delta));
            } else if ((flags & 0x06U) == 0x06U) {
                write_varint_u32(out, find_client_index(clients, op.left_origin->client_id));
                write_varint_u32(out, op.left_origin->clock);
            }
            if ((flags & 0x30U) == 0x10U) {
                const int64_t delta = static_cast<int64_t>(op.right_origin->clock) - static_cast<int64_t>(op.id.clock);
                write_varint_u64(out, zigzag_encode_i64(delta));
            } else if ((flags & 0x30U) == 0x20U) {
                write_varint_u32(out, find_client_index(clients, op.right_origin->client_id));
                write_varint_u32(out, op.right_origin->clock);
            }
            write_string(out, op.text);

            if (!op.text.empty() &&
                op.text.size() <= static_cast<size_t>(std::numeric_limits<uint32_t>::max() - op.id.clock)) {
                const uint32_t text_len = static_cast<uint32_t>(op.text.size());
                prev_end_id = ItemId{group.client_id, op.id.clock + text_len - 1};
                expected_clock = op.id.clock + text_len;
            } else {
                prev_end_id.reset();
                expected_clock = op.id.clock;
            }
        }
    }

    write_varint_u64(out, static_cast<uint64_t>(delete_groups.size()));
    for (const auto& group : delete_groups) {
        write_varint_u32(out, find_client_index(clients, group.client_id));
        write_varint_u64(out, static_cast<uint64_t>(group.end - group.begin));
        uint32_t prev_end = 0;
        for (size_t idx = group.begin; idx < group.end; ++idx) {
            const Operation& del = deletes[idx];
            write_varint_u32(out, idx == group.begin ? del.id.clock : del.id.clock - prev_end);
            write_varint_u32(out, del.delete_len);
            prev_end = del.id.clock + del.delete_len;
        }
    }

    return out;
}

bool apply_delta(YataDoc& doc, std::span<const uint8_t> data, uint32_t* integrated_count) { if (data.size() >= 2 && data[0] == static_cast<uint8_t>('Z') && data[1] == static_cast<uint8_t>('D')) { FormatHeader header; std::size_t payload_offset = 0; if (!parse_format_header(data, static_cast<uint8_t>('D'), kDeltaVersion, header, payload_offset)) return false; data = data.subspan(payload_offset); }
    if (data.size() >= 2 &&
        data[0] == kCodecVersion &&
        data[1] == static_cast<uint8_t>(ContainerTag::DocDelta)) {
        return apply_compact_delta(doc, data, integrated_count);
    }
    return apply_legacy_delta(doc, data, integrated_count);
}

std::vector<uint8_t> encode_map_entries(const std::vector<MapEntry>& entries) {
    size_t capacity = saturating_add(2, varint_size_u64(static_cast<uint64_t>(entries.size())));
    for (const auto& e : entries) {
        capacity = saturating_add(capacity, string_size(e.key));
        capacity = saturating_add(capacity, varint_size_u64(e.timestamp));
        capacity = saturating_add(capacity, varint_size_u64(e.client_id));
        capacity = saturating_add(capacity, 1);
        if (!e.deleted) {
            capacity = saturating_add(capacity, string_size(e.value));
        }
    }
    std::vector<uint8_t> out;
    out.reserve(capacity);
    out.push_back(kCodecVersion);
    out.push_back(static_cast<uint8_t>(ContainerTag::MapDelta));
    write_varint_u64(out, static_cast<uint64_t>(entries.size()));
    for (const auto& e : entries) {
        write_string(out, e.key);
        write_varint_u64(out, e.timestamp);
        write_varint_u64(out, e.client_id);
        out.push_back(e.deleted ? 1U : 0U);
        if (!e.deleted) {
            write_string(out, e.value);
        }
    }
    return out;
}

std::vector<uint8_t> encode_map_delta(const ZorvMap& map) {
    return encode_map_entries(map.all_entries());
}

std::vector<uint8_t> encode_map_delta_since(const ZorvMap& map, const MapStateVector& remote_sv) {
    return encode_map_entries(map.diff_entries(remote_sv));
}

bool apply_map_delta(ZorvMap& map, std::span<const uint8_t> data, uint32_t* applied_count) {
    if (!read_container_header(data, ContainerTag::MapDelta)) {
        return false;
    }
    uint64_t count = 0;
    if (!read_varint_u64(data, count) || !batch_count_fits(count, data, 4)) {
        return false;
    }
    std::vector<MapEntry> parsed;
    parsed.reserve(static_cast<size_t>(count));
    for (uint64_t i = 0; i < count; ++i) {
        parsed.emplace_back();
        MapEntry& e = parsed.back();
        uint8_t del = 0;
        if (!read_string(data, e.key) ||
            !read_varint_u64(data, e.timestamp) ||
            !read_varint_u64(data, e.client_id) ||
            !read_u8(data, del) ||
            del > 1U) {
            return false;
        }
        e.deleted = del == 1U;
        if (!e.deleted && !read_string(data, e.value)) {
            return false;
        }
    }
    if (!data.empty()) {
        return false;
    }
    uint32_t applied = 0;
    for (const auto& e : parsed) {
        if (map.integrate(e)) {
            ++applied;
        }
    }
    if (applied_count != nullptr) {
        *applied_count = applied;
    }
    return true;
}

std::vector<uint8_t> encode_map_state_vector(const MapStateVector& sv) {
    size_t capacity = varint_size_u64(static_cast<uint64_t>(sv.size()));
    for (const auto& [cid, ts] : sv) {
        capacity = saturating_add(capacity, varint_size_u64(cid));
        capacity = saturating_add(capacity, varint_size_u64(ts));
    }
    std::vector<uint8_t> out;
    out.reserve(capacity);
    write_varint_u64(out, static_cast<uint64_t>(sv.size()));
    for (const auto& [cid, ts] : sv) {
        write_varint_u64(out, cid);
        write_varint_u64(out, ts);
    }
    return out;
}

std::optional<MapStateVector> decode_map_state_vector(std::span<const uint8_t> data) {
    uint64_t count = 0;
    if (!read_varint_u64(data, count) || !batch_count_fits(count, data, 2)) {
        return std::nullopt;
    }
    MapStateVector sv;
    for (uint64_t i = 0; i < count; ++i) {
        uint64_t cid = 0;
        uint64_t ts = 0;
        if (!read_varint_u64(data, cid) || !read_varint_u64(data, ts)) {
            return std::nullopt;
        }
        auto& cur = sv[cid];
        if (ts > cur) {
            cur = ts;
        }
    }
    if (!data.empty()) {
        return std::nullopt;
    }
    return sv;
}

std::vector<uint8_t> encode_list_delta(const ZorvList& list) {
    auto ops = list.all_ops();
    size_t capacity = saturating_add(2, varint_size_u64(static_cast<uint64_t>(ops.size())));
    for (const auto& op : ops) {
        capacity = saturating_add(capacity, 1);
        capacity = saturating_add(capacity, item_id_size(op.id));
        if (op.kind == ListOp::Kind::Insert) {
            if (op.left_origin.has_value()) {
                capacity = saturating_add(capacity, item_id_size(*op.left_origin));
            }
            if (op.right_origin.has_value()) {
                capacity = saturating_add(capacity, item_id_size(*op.right_origin));
            }
            capacity = saturating_add(capacity, string_size(op.value));
        }
    }
    std::vector<uint8_t> out;
    out.reserve(capacity);
    out.push_back(kCodecVersion);
    out.push_back(static_cast<uint8_t>(ContainerTag::ListDelta));
    write_varint_u64(out, static_cast<uint64_t>(ops.size()));
    for (const auto& op : ops) {
        uint8_t flags = static_cast<uint8_t>(op.kind);
        if (op.kind == ListOp::Kind::Insert) {
            if (op.left_origin.has_value()) {
                flags |= 0x02U;
            }
            if (op.right_origin.has_value()) {
                flags |= 0x04U;
            }
        }
        out.push_back(flags);
        write_item_id(out, op.id);
        if (op.kind == ListOp::Kind::Insert) {
            if (op.left_origin.has_value()) {
                write_item_id(out, *op.left_origin);
            }
            if (op.right_origin.has_value()) {
                write_item_id(out, *op.right_origin);
            }
            write_string(out, op.value);
        }
    }
    return out;
}

bool apply_list_delta(ZorvList& list, std::span<const uint8_t> data) {
    if (!read_container_header(data, ContainerTag::ListDelta)) {
        return false;
    }
    uint64_t count = 0;
    if (!read_varint_u64(data, count) || !batch_count_fits(count, data, 3)) {
        return false;
    }
    std::vector<ListOp> ops;
    ops.reserve(static_cast<size_t>(count));
    for (uint64_t i = 0; i < count; ++i) {
        uint8_t flags = 0;
        if (!read_u8(data, flags)) {
            return false;
        }
        uint8_t kind_raw = flags & 0x01U;
        if (kind_raw == 0 && (flags & ~0x06U) != 0) {
            return false;
        }
        if (kind_raw != 0 && flags != 0x01U) {
            return false;
        }
        ops.emplace_back();
        ListOp& op = ops.back();
        op.kind = kind_raw == 0 ? ListOp::Kind::Insert : ListOp::Kind::Delete;
        if (!read_item_id(data, op.id)) {
            return false;
        }
        if (op.kind == ListOp::Kind::Insert) {
            if ((flags & 0x02U) != 0) {
                op.left_origin = ItemId{};
                if (!read_item_id(data, *op.left_origin)) {
                    return false;
                }
            }
            if ((flags & 0x04U) != 0) {
                op.right_origin = ItemId{};
                if (!read_item_id(data, *op.right_origin)) {
                    return false;
                }
            }
            if (!read_string(data, op.value)) {
                return false;
            }
        }
    }
    if (!data.empty()) {
        return false;
    }
    for (const auto& op : ops) {
        list.integrate(op);
    }
    return true;
}

std::vector<uint8_t> encode_marks_delta(const MarkSet& marks) {
    auto ops = marks.all_ops();
    size_t capacity = saturating_add(2, varint_size_u64(static_cast<uint64_t>(ops.size())));
    for (const auto& op : ops) {
        capacity = saturating_add(capacity, item_id_size(op.id));
        capacity = saturating_add(capacity, item_id_size(op.start));
        capacity = saturating_add(capacity, item_id_size(op.end));
        capacity = saturating_add(capacity, string_size(op.attr));
        capacity = saturating_add(capacity, varint_size_u64(op.timestamp));
        capacity = saturating_add(capacity, 1);
        if (op.active) {
            capacity = saturating_add(capacity, string_size(op.value));
        }
    }
    std::vector<uint8_t> out;
    out.reserve(capacity);
    out.push_back(kCodecVersion);
    out.push_back(static_cast<uint8_t>(ContainerTag::MarksDelta));
    write_varint_u64(out, static_cast<uint64_t>(ops.size()));
    for (const auto& op : ops) {
        write_item_id(out, op.id);
        write_item_id(out, op.start);
        write_item_id(out, op.end);
        write_string(out, op.attr);
        write_varint_u64(out, op.timestamp);
        out.push_back(op.active ? 1U : 0U);
        if (op.active) {
            write_string(out, op.value);
        }
    }
    return out;
}

bool apply_marks_delta(MarkSet& marks, std::span<const uint8_t> data) {
    if (!read_container_header(data, ContainerTag::MarksDelta)) {
        return false;
    }
    uint64_t count = 0;
    if (!read_varint_u64(data, count) || !batch_count_fits(count, data, 9)) {
        return false;
    }
    std::vector<MarkOp> ops;
    ops.reserve(static_cast<size_t>(count));
    for (uint64_t i = 0; i < count; ++i) {
        ops.emplace_back();
        MarkOp& op = ops.back();
        uint8_t act = 0;
        if (!read_item_id(data, op.id) ||
            !read_item_id(data, op.start) ||
            !read_item_id(data, op.end) ||
            !read_string(data, op.attr) ||
            !read_varint_u64(data, op.timestamp) ||
            !read_u8(data, act) ||
            act > 1U) {
            return false;
        }
        op.active = act == 1U;
        if (op.active && !read_string(data, op.value)) {
            return false;
        }
    }
    if (!data.empty()) {
        return false;
    }
    for (const auto& op : ops) {
        marks.integrate(op);
    }
    return true;
}

}
