#include "binary_codec.hpp"

#include <cstddef>
#include <cstdint>
#include <cstring>
#include <limits>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <vector>

namespace crdt::codec {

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

std::vector<uint8_t> encode_delta(const YataDoc& doc, const StateVector& remote_sv) {
    std::vector<Operation> inserts = doc.collect_missing_inserts(remote_sv);
    std::vector<Operation> deletes = doc.collect_deletes();

    size_t capacity = varint_size_u64(static_cast<uint64_t>(inserts.size()));
    for (const auto& op : inserts) {
        capacity = saturating_add(capacity, operation_size(op));
    }
    capacity = saturating_add(capacity, varint_size_u64(static_cast<uint64_t>(deletes.size())));
    for (const auto& del : deletes) {
        capacity = saturating_add(capacity, item_id_size(del.id));
        capacity = saturating_add(capacity, varint_size_u32(del.delete_len));
    }
    std::vector<uint8_t> out;
    out.reserve(capacity);
    write_varint_u64(out, static_cast<uint64_t>(inserts.size()));
    for (const auto& op : inserts) {
        write_operation_into(out, op);
    }
    write_varint_u64(out, static_cast<uint64_t>(deletes.size()));
    for (const auto& del : deletes) {
        write_varint_u64(out, del.id.client_id);
        write_varint_u32(out, del.id.clock);
        write_varint_u32(out, del.delete_len);
    }
    return out;
}

bool apply_delta(YataDoc& doc, std::span<const uint8_t> data) {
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

    for (const auto& op : inserts) {
        doc.integrate(op);
    }
    for (const auto& del : deletes) {
        Operation op;
        op.kind = Operation::Kind::Delete;
        op.id = del.id;
        op.delete_len = del.delete_len;
        doc.integrate(op);
    }
    return true;
}

std::vector<uint8_t> encode_map_delta(const ZorvMap& map) {
    auto entries = map.all_entries();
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

bool apply_map_delta(ZorvMap& map, std::span<const uint8_t> data) {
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
    for (const auto& e : parsed) {
        map.integrate(e);
    }
    return true;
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
