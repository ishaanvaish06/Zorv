#include "binary_codec.hpp"
#include "marks.hpp"
#include "types.hpp"
#include "undo_manager.hpp"
#include "yata_doc.hpp"
#include "zorv_list.hpp"
#include "zorv_map.hpp"

#include <algorithm>
#include <chrono>
#include <cstdint>
#include <cstdlib>
#include <iostream>
#include <limits>
#include <memory>
#include <optional>
#include <random>
#include <span>
#include <utility>
#include <string>
#include <vector>

namespace {

using crdt::DocStats;
using crdt::ItemId;
using crdt::Operation;
using crdt::StateVector;
using crdt::YataDoc;

struct TestRunner {
    int passed = 0;
    int failed = 0;

    void check(bool cond, const char* expr, int line) {
        if (!cond) {
            std::cerr << "FAIL line " << line << ": " << expr << '\n';
            ++failed;
        }
    }

    template <typename Fn>
    void run(const char* name, Fn&& fn) {
        int before_failed = failed;
        fn();
        if (failed == before_failed) {
            ++passed;
            std::cout << "[PASS] " << name << '\n';
        } else {
            std::cout << "[FAIL] " << name << '\n';
        }
    }
};

#define CHECK(runner, cond) (runner).check((cond), #cond, __LINE__)

void test_partial_insert_ranges(TestRunner& tr) {
    YataDoc doc(99);
    Operation prefix;
    prefix.id = ItemId{1, 0};
    prefix.text = "abc";
    Operation suffix;
    suffix.id = ItemId{1, 4};
    suffix.left_origin = ItemId{1, 3};
    suffix.text = "efg";
    Operation middle;
    middle.id = ItemId{1, 3};
    middle.left_origin = ItemId{1, 2};
    middle.text = "d";
    CHECK(tr, doc.integrate(prefix));
    CHECK(tr, !doc.integrate(suffix));
    CHECK(tr, doc.integrate(middle));
    CHECK(tr, doc.get_text() == "abcdefg");

    YataDoc partial(100);
    Operation first;
    first.id = ItemId{2, 0};
    first.text = "abc";
    Operation tail;
    tail.id = ItemId{2, 4};
    tail.text = "efg";
    CHECK(tr, partial.integrate(first));
    CHECK(tr, partial.integrate(tail));
    Operation full;
    full.id = ItemId{2, 0};
    full.text = "abcdefg";
    CHECK(tr, partial.integrate(full));
    CHECK(tr, partial.get_text() == "abcdefg");
    CHECK(tr, partial.get_stats().active_chars == 7);
    CHECK(tr, !partial.integrate(full));
    CHECK(tr, partial.get_stats().active_chars == 7);
}

void test_concurrent_insert_at_index_0(TestRunner& tr) {
    std::vector<Operation> ops;
    for (uint64_t cid = 1; cid <= 5; ++cid) {
        YataDoc doc(cid);
        std::string ch(1, static_cast<char>('A' + static_cast<int>(cid - 1)));
        ops.push_back(doc.local_insert(0, ch));
    }

    std::mt19937_64 rng(42);
    std::string expected = "ABCDE";
    for (int trial = 0; trial < 20; ++trial) {
        std::vector<Operation> shuffled = ops;
        std::shuffle(shuffled.begin(), shuffled.end(), rng);
        YataDoc replica(100 + static_cast<uint64_t>(trial));
        for (const auto& op : shuffled) {
            replica.integrate(op);
        }
        CHECK(tr, replica.get_text() == expected);
        CHECK(tr, replica.get_stats().active_chars == 5);
        CHECK(tr, replica.get_stats().pending_ops == 0);
    }

    YataDoc p1(1);
    YataDoc p2(2);
    Operation base = p1.local_insert(0, "Z");
    p2.integrate(base);

    Operation c1 = p1.local_insert(0, "1");
    Operation c2 = p2.local_insert(0, "2");
    p1.integrate(c2);
    p2.integrate(c1);

    CHECK(tr, p1.get_text() == "12Z");
    CHECK(tr, p2.get_text() == "12Z");
}

void test_rle_split_and_tombstone(TestRunner& tr) {
    YataDoc doc(1);
    doc.local_insert(0, "a");
    doc.local_insert(1, "b");
    doc.local_insert(2, "c");
    doc.local_insert(3, "d");
    doc.local_insert(4, "e");

    DocStats s1 = doc.get_stats();
    CHECK(tr, doc.get_text() == "abcde");
    CHECK(tr, s1.active_chars == 5);
    CHECK(tr, s1.tombstone_chars == 0);
    CHECK(tr, s1.block_count == 1);

    doc.local_insert(2, "X");
    DocStats s2 = doc.get_stats();
    CHECK(tr, doc.get_text() == "abXcde");
    CHECK(tr, s2.active_chars == 6);
    CHECK(tr, s2.block_count == 3);

    auto del_ops = doc.local_delete(4, 1);
    CHECK(tr, del_ops.size() == 1);
    DocStats s3 = doc.get_stats();
    CHECK(tr, doc.get_text() == "abXce");
    CHECK(tr, s3.active_chars == 5);
    CHECK(tr, s3.tombstone_chars == 1);
    CHECK(tr, s3.block_count == 5);

    YataDoc peer2(2);
    auto delta = crdt::codec::encode_delta(doc, peer2.get_state_vector());
    CHECK(tr, crdt::codec::apply_delta(peer2, delta));
    CHECK(tr, peer2.get_text() == "abXce");
    CHECK(tr, peer2.get_stats().active_chars == 5);
    CHECK(tr, peer2.get_state_vector() == doc.get_state_vector());
}

void test_binary_codec_roundtrip(TestRunner& tr) {
    std::vector<uint64_t> vals{
        0ULL,
        1ULL,
        127ULL,
        128ULL,
        16383ULL,
        16384ULL,
        std::numeric_limits<uint32_t>::max(),
        std::numeric_limits<uint64_t>::max(),
    };
    for (uint64_t v : vals) {
        std::vector<uint8_t> buf;
        crdt::codec::write_varint_u64(buf, v);
        std::span<const uint8_t> sp(buf);
        uint64_t decoded = 0;
        CHECK(tr, crdt::codec::read_varint_u64(sp, decoded));
        CHECK(tr, decoded == v);
        CHECK(tr, sp.empty());
    }

    StateVector sv;
    sv.update(1, 0);
    sv.update(9999999999ULL, 424242);
    auto sv_bytes = crdt::codec::encode_state_vector(sv);
    auto sv_dec = crdt::codec::decode_state_vector(sv_bytes);
    CHECK(tr, sv_dec.has_value());
    CHECK(tr, *sv_dec == sv);

    Operation ins;
    ins.kind = Operation::Kind::Insert;
    ins.id = ItemId{77, 12};
    ins.left_origin = ItemId{77, 11};
    ins.right_origin = ItemId{88, 3};
    ins.text = "hello_binary";
    auto ins_bytes = crdt::codec::encode_operation(ins);
    auto ins_dec = crdt::codec::decode_operation(ins_bytes);
    CHECK(tr, ins_dec.has_value());
    CHECK(tr, *ins_dec == ins);

    Operation del;
    del.kind = Operation::Kind::Delete;
    del.id = ItemId{77, 5};
    del.delete_len = 9;
    auto del_bytes = crdt::codec::encode_operation(del);
    auto del_dec = crdt::codec::decode_operation(del_bytes);
    CHECK(tr, del_dec.has_value());
    CHECK(tr, *del_dec == del);

    std::span<const uint8_t> truncated(ins_bytes.data(), ins_bytes.size() - 1);
    CHECK(tr, !crdt::codec::decode_operation(truncated).has_value());
    YataDoc empty_doc(1);
    CHECK(tr, !crdt::codec::apply_delta(empty_doc, truncated));
}

void test_binary_codec_large_batches_and_malformed_counts(TestRunner& tr) {
    std::vector<uint8_t> truncated_varint{0x80U};
    std::span<const uint8_t> truncated_span(truncated_varint);
    uint64_t decoded_u64 = 0;
    CHECK(tr, !crdt::codec::read_varint_u64(truncated_span, decoded_u64));
    CHECK(tr, truncated_span.empty());

    std::vector<uint8_t> overflowing_varint(10, 0xFFU);
    overflowing_varint.back() = 0x02U;
    std::span<const uint8_t> overflowing_span(overflowing_varint);
    CHECK(tr, !crdt::codec::read_varint_u64(overflowing_span, decoded_u64));
    CHECK(tr, overflowing_span.empty());

    std::vector<uint8_t> too_wide_u32;
    crdt::codec::write_varint_u64(too_wide_u32, std::numeric_limits<uint64_t>::max());
    std::span<const uint8_t> too_wide_span(too_wide_u32);
    uint32_t decoded_u32 = 0;
    CHECK(tr, !crdt::codec::read_varint_u32(too_wide_span, decoded_u32));

    StateVector large_sv;
    for (uint64_t i = 0; i < 4096; ++i) {
        large_sv.update(1000000ULL + i * 131ULL, static_cast<uint32_t>(i * 17ULL));
    }
    auto large_sv_bytes = crdt::codec::encode_state_vector(large_sv);
    auto large_sv_decoded = crdt::codec::decode_state_vector(large_sv_bytes);
    CHECK(tr, large_sv_decoded.has_value());
    if (large_sv_decoded.has_value()) {
        CHECK(tr, large_sv_decoded.value() == large_sv);
    }

    auto malformed_count = [](std::vector<uint8_t> bytes) {
        crdt::codec::write_varint_u64(bytes, 100);
        bytes.insert(bytes.end(), 10, 0);
        return bytes;
    };
    CHECK(tr, !crdt::codec::decode_state_vector(malformed_count({})).has_value());

    constexpr uint32_t kInsertOps = 2048;
    constexpr uint32_t kCharsPerOp = 16;
    constexpr uint32_t kDeleteOps = 1024;
    std::vector<uint8_t> delta;
    crdt::codec::write_varint_u64(delta, kInsertOps);
    for (uint32_t i = 0; i < kInsertOps; ++i) {
        delta.push_back(i == 0 ? 0x00U : 0x02U);
        crdt::codec::write_varint_u64(delta, 77);
        crdt::codec::write_varint_u32(delta, i * kCharsPerOp);
        if (i != 0) {
            crdt::codec::write_varint_u64(delta, 77);
            crdt::codec::write_varint_u32(delta, i * kCharsPerOp - 1);
        }
        std::string text(kCharsPerOp, static_cast<char>('a' + static_cast<int>(i % 26)));
        crdt::codec::write_varint_u64(delta, text.size());
        delta.insert(delta.end(), text.begin(), text.end());
    }
    crdt::codec::write_varint_u64(delta, kDeleteOps);
    for (uint32_t i = 0; i < kDeleteOps; ++i) {
        crdt::codec::write_varint_u64(delta, 77);
        crdt::codec::write_varint_u32(delta, i);
        crdt::codec::write_varint_u32(delta, 1);
    }

    YataDoc large_doc(88);
    CHECK(tr, crdt::codec::apply_delta(large_doc, delta));
    std::string expected_text;
    for (uint32_t i = kDeleteOps / kCharsPerOp; i < kInsertOps; ++i) {
        expected_text.append(kCharsPerOp, static_cast<char>('a' + static_cast<int>(i % 26)));
    }
    CHECK(tr, large_doc.get_text() == expected_text);
    CHECK(tr, large_doc.get_stats().pending_ops == 0);

    YataDoc malformed_doc(89);
    CHECK(tr, !crdt::codec::apply_delta(malformed_doc, malformed_count({})));
    std::vector<uint8_t> malformed_deletes;
    crdt::codec::write_varint_u64(malformed_deletes, 0);
    malformed_deletes = malformed_count(malformed_deletes);
    CHECK(tr, !crdt::codec::apply_delta(malformed_doc, malformed_deletes));
    CHECK(tr, malformed_doc.get_text().empty());

    crdt::ZorvMap map_source(1);
    for (size_t i = 0; i < 1024; ++i) {
        map_source.set("key_" + std::to_string(i), std::string(32, static_cast<char>('a' + static_cast<int>(i % 26))));
    }
    crdt::ZorvMap map_dest(2);
    CHECK(tr, crdt::codec::apply_map_delta(map_dest, crdt::codec::encode_map_delta(map_source)));
    CHECK(tr, map_dest.active_entries().size() == 1024);
    CHECK(tr, map_dest.get("key_1023") == map_source.get("key_1023"));
    CHECK(tr, !crdt::codec::apply_map_delta(map_dest, malformed_count({1, 2})));

    crdt::ZorvList list_source(1);
    for (size_t i = 0; i < 512; ++i) {
        list_source.insert(i, std::string(32, static_cast<char>('a' + static_cast<int>(i % 26))));
    }
    crdt::ZorvList list_dest(2);
    CHECK(tr, crdt::codec::apply_list_delta(list_dest, crdt::codec::encode_list_delta(list_source)));
    CHECK(tr, list_dest.items() == list_source.items());
    CHECK(tr, !crdt::codec::apply_list_delta(list_dest, malformed_count({1, 3})));

    crdt::MarkSet marks_source(1);
    for (uint32_t i = 0; i < 512; ++i) {
        marks_source.add_mark(
            ItemId{77, i * 2},
            ItemId{77, i * 2 + 1},
            "attr_" + std::to_string(i),
            std::string(32, static_cast<char>('a' + static_cast<int>(i % 26))));
    }
    crdt::MarkSet marks_dest(2);
    CHECK(tr, crdt::codec::apply_marks_delta(marks_dest, crdt::codec::encode_marks_delta(marks_source)));
    CHECK(tr, marks_dest.all_ops() == marks_source.all_ops());
    CHECK(tr, !crdt::codec::apply_marks_delta(marks_dest, malformed_count({1, 4})));
}

void test_pending_out_of_order_flush(TestRunner& tr) {
    YataDoc producer(1);
    Operation op0 = producer.local_insert(0, "a");
    Operation op1 = producer.local_insert(1, "b");
    Operation op2 = producer.local_insert(2, "c");
    auto del_ops = producer.local_delete(1, 1);
    CHECK(tr, del_ops.size() == 1);

    YataDoc consumer(2);
    CHECK(tr, !consumer.integrate(del_ops[0]));
    CHECK(tr, !consumer.integrate(op2));
    CHECK(tr, !consumer.integrate(op1));
    CHECK(tr, consumer.get_stats().pending_ops == 3);

    CHECK(tr, consumer.integrate(op0));
    CHECK(tr, consumer.get_stats().pending_ops == 0);
    CHECK(tr, consumer.get_text() == "ac");
    CHECK(tr, consumer.get_stats().active_chars == 2);
    CHECK(tr, consumer.get_stats().tombstone_chars == 1);
}

void test_fuzz_convergence_5_peers_100k_ops(TestRunner& tr) {
    constexpr size_t kNumPeers = 5;
    constexpr size_t kTotalOps = 100000;
    std::mt19937_64 rng(0xC4D72026ULL);

    std::vector<std::unique_ptr<YataDoc>> generators;
    for (size_t i = 0; i < kNumPeers; ++i) {
        generators.push_back(std::make_unique<YataDoc>(static_cast<uint64_t>(i + 1)));
    }

    std::vector<Operation> log_ops;
    log_ops.reserve(kTotalOps + 512);
    std::vector<std::vector<Operation>> peer_outboxes(kNumPeers);

    size_t generated_ops = 0;
    while (generated_ops < kTotalOps) {
        size_t p = static_cast<size_t>(rng() % kNumPeers);
        YataDoc& doc = *generators[p];
        size_t active = doc.get_stats().active_chars;

        if (active == 0 || (rng() % 100) < 72) {
            size_t idx = active == 0 ? 0 : static_cast<size_t>(rng() % (active + 1));
            size_t burst = (rng() % 5 == 0) ? static_cast<size_t>((rng() % 4) + 2) : 1;
            std::string txt;
            txt.reserve(burst);
            for (size_t k = 0; k < burst; ++k) {
                txt.push_back(static_cast<char>('a' + static_cast<int>(rng() % 26)));
            }
            Operation op = doc.local_insert(idx, txt);
            log_ops.push_back(op);
            for (size_t q = 0; q < kNumPeers; ++q) {
                if (q != p) {
                    peer_outboxes[q].push_back(op);
                }
            }
            ++generated_ops;
        } else {
            size_t idx = static_cast<size_t>(rng() % active);
            size_t max_len = std::min<size_t>(4, active - idx);
            size_t len = static_cast<size_t>((rng() % max_len) + 1);
            auto dels = doc.local_delete(idx, len);
            for (const auto& d : dels) {
                if (generated_ops >= kTotalOps) {
                    break;
                }
                log_ops.push_back(d);
                for (size_t q = 0; q < kNumPeers; ++q) {
                    if (q != p) {
                        peer_outboxes[q].push_back(d);
                    }
                }
                ++generated_ops;
            }
        }

        if ((generated_ops % 250) == 0) {
            size_t target = static_cast<size_t>(rng() % kNumPeers);
            auto& inbox = peer_outboxes[target];
            if (!inbox.empty()) {
                size_t take = std::min<size_t>(inbox.size(), static_cast<size_t>((rng() % 32) + 1));
                for (size_t t = 0; t < take; ++t) {
                    size_t pick = static_cast<size_t>(rng() % inbox.size());
                    generators[target]->integrate(inbox[pick]);
                    inbox[pick] = std::move(inbox.back());
                    inbox.pop_back();
                }
            }
        }
    }

    CHECK(tr, log_ops.size() == kTotalOps);

    std::vector<std::unique_ptr<YataDoc>> peers;
    for (size_t i = 0; i < kNumPeers; ++i) {
        peers.push_back(std::make_unique<YataDoc>(static_cast<uint64_t>(1000 + i)));
    }

    for (size_t p = 0; p < kNumPeers; ++p) {
        std::vector<Operation> delivery = log_ops;
        size_t dup_count = kTotalOps / 10;
        delivery.reserve(delivery.size() + dup_count);
        for (size_t d = 0; d < dup_count; ++d) {
            delivery.push_back(log_ops[static_cast<size_t>(rng() % log_ops.size())]);
        }

        std::shuffle(delivery.begin(), delivery.end(), rng);
        if (p == 0) {
            std::reverse(delivery.begin(), delivery.end());
        }

        for (const auto& op : delivery) {
            peers[p]->integrate(op);
        }

        CHECK(tr, peers[p]->get_stats().pending_ops == 0);
    }

    const std::string reference_text = peers[0]->get_text();
    const size_t reference_active = peers[0]->get_stats().active_chars;
    const StateVector reference_sv = peers[0]->get_state_vector();

    CHECK(tr, reference_text.size() == reference_active);
    CHECK(tr, reference_active > 0);

    for (size_t p = 1; p < kNumPeers; ++p) {
        CHECK(tr, peers[p]->get_text() == reference_text);
        CHECK(tr, peers[p]->get_stats().active_chars == reference_active);
        CHECK(tr, peers[p]->get_state_vector() == reference_sv);
    }

    YataDoc delta_peer(2000);
    auto delta = crdt::codec::encode_delta(*peers[0], delta_peer.get_state_vector());
    CHECK(tr, crdt::codec::apply_delta(delta_peer, delta));
    CHECK(tr, delta_peer.get_stats().pending_ops == 0);
    CHECK(tr, delta_peer.get_text() == reference_text);
    CHECK(tr, delta_peer.get_stats().active_chars == reference_active);
    CHECK(tr, delta_peer.get_state_vector() == reference_sv);
}

void test_evil_inputs_and_idempotency(TestRunner& tr) {
    YataDoc producer(1);
    Operation ins_op = producer.local_insert(0, "hello_world");
    auto del_ops = producer.local_delete(5, 4);
    CHECK(tr, del_ops.size() == 1);
    CHECK(tr, producer.get_text() == "hellold");

    YataDoc consumer(2);
    CHECK(tr, !consumer.integrate(del_ops[0]));
    CHECK(tr, consumer.get_stats().pending_ops == 1);
    CHECK(tr, consumer.integrate(ins_op));
    CHECK(tr, consumer.get_stats().pending_ops == 0);
    CHECK(tr, consumer.get_text() == "hellold");
    CHECK(tr, consumer.get_stats().active_chars == 7);
    CHECK(tr, consumer.get_stats().tombstone_chars == 4);

    auto full_delta = crdt::codec::encode_delta(producer, StateVector{});
    YataDoc idem_peer(3);
    CHECK(tr, crdt::codec::apply_delta(idem_peer, full_delta));
    const std::string text_once = idem_peer.get_text();
    const DocStats stats_once = idem_peer.get_stats();
    const StateVector sv_once = idem_peer.get_state_vector();

    CHECK(tr, crdt::codec::apply_delta(idem_peer, full_delta));
    CHECK(tr, crdt::codec::apply_delta(idem_peer, full_delta));
    CHECK(tr, idem_peer.get_text() == text_once);
    CHECK(tr, idem_peer.get_stats().active_chars == stats_once.active_chars);
    CHECK(tr, idem_peer.get_stats().tombstone_chars == stats_once.tombstone_chars);
    CHECK(tr, idem_peer.get_stats().block_count == stats_once.block_count);
    CHECK(tr, idem_peer.get_state_vector() == sv_once);

    YataDoc safe_doc(4);
    std::vector<uint8_t> empty_buf;
    CHECK(tr, !crdt::codec::apply_delta(safe_doc, empty_buf));

    std::vector<uint8_t> one_byte{0xFF};
    CHECK(tr, !crdt::codec::apply_delta(safe_doc, one_byte));

    std::vector<uint8_t> bad_varint{0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0x01};
    CHECK(tr, !crdt::codec::apply_delta(safe_doc, bad_varint));

    for (size_t cut = 0; cut < full_delta.size(); ++cut) {
        std::span<const uint8_t> prefix(full_delta.data(), cut);
        YataDoc scratch(5);
        CHECK(tr, !crdt::codec::apply_delta(scratch, prefix));
    }

    std::vector<uint8_t> trailing = full_delta;
    trailing.push_back(0x42);
    YataDoc trailing_doc(6);
    CHECK(tr, !crdt::codec::apply_delta(trailing_doc, trailing));
    CHECK(tr, safe_doc.get_text().empty());

    YataDoc overlap_doc(7);
    CHECK(tr, overlap_doc.integrate(Operation{Operation::Kind::Insert, ItemId{1, 0}, std::nullopt, std::nullopt, "abc", 0}));
    CHECK(tr, overlap_doc.integrate(Operation{Operation::Kind::Insert, ItemId{1, 4}, ItemId{1, 2}, std::nullopt, "efg", 0}));
    CHECK(tr, overlap_doc.integrate(Operation{Operation::Kind::Insert, ItemId{1, 2}, std::nullopt, std::nullopt, "cdef", 0}));
    CHECK(tr, overlap_doc.get_text() == "abcdefg");
    CHECK(tr, overlap_doc.get_stats().active_chars == 7);

    YataDoc ovf_doc(8);
    ovf_doc.local_insert(0, "x");
    CHECK(tr, !ovf_doc.integrate(Operation{Operation::Kind::Delete, ItemId{1, 0xFFFFFFF0U}, std::nullopt, std::nullopt, "", 0x20U}));
    CHECK(tr, ovf_doc.get_stats().pending_ops == 0);
    CHECK(tr, !ovf_doc.integrate(Operation{Operation::Kind::Insert, ItemId{1, 0xFFFFFFF8U}, std::nullopt, std::nullopt, "0123456789", 0}));
    CHECK(tr, ovf_doc.get_text() == "x");

    YataDoc dedup_doc(9);
    Operation orphan{Operation::Kind::Insert, ItemId{2, 5}, ItemId{2, 4}, std::nullopt, "z", 0};
    CHECK(tr, !dedup_doc.integrate(orphan));
    CHECK(tr, !dedup_doc.integrate(orphan));
    CHECK(tr, !dedup_doc.integrate(orphan));
    CHECK(tr, dedup_doc.get_stats().pending_ops == 1);

    std::vector<uint8_t> bad_flags{0x80U, 0x01U, 0x00U, 0x01U, 'x'};
    CHECK(tr, !crdt::codec::decode_operation(bad_flags).has_value());
}

void test_multi_peer_undo_redo_convergence(TestRunner& tr) {
    YataDoc p1(1);
    YataDoc p2(2);
    crdt::UndoManager u1(p1);
    crdt::UndoManager u2(p2);

    Operation base = u1.local_insert(0, "hello");
    CHECK(tr, p2.integrate(base));

    Operation p2_ins = u2.local_insert(2, "WORLD");
    CHECK(tr, p1.integrate(p2_ins));
    CHECK(tr, p1.get_text() == "heWORLDllo");
    CHECK(tr, p2.get_text() == "heWORLDllo");

    CHECK(tr, u1.can_undo());
    auto undo1 = u1.undo();
    CHECK(tr, !undo1.empty());
    CHECK(tr, p1.get_text() == "WORLD");
    for (const auto& op : undo1) {
        p2.integrate(op);
    }
    CHECK(tr, p2.get_text() == "WORLD");

    CHECK(tr, u1.can_redo());
    auto redo1 = u1.redo();
    CHECK(tr, !redo1.empty());
    CHECK(tr, p1.get_text() == "heWORLDllo");
    for (const auto& op : redo1) {
        p2.integrate(op);
    }
    CHECK(tr, p2.get_text() == "heWORLDllo");

    auto del2 = u2.local_delete(2, 5);
    for (const auto& op : del2) {
        p1.integrate(op);
    }
    CHECK(tr, p1.get_text() == "hello");
    CHECK(tr, p2.get_text() == "hello");

    auto undo2 = u2.undo();
    for (const auto& op : undo2) {
        p1.integrate(op);
    }
    CHECK(tr, p1.get_text() == "heWORLDllo");
    CHECK(tr, p2.get_text() == "heWORLDllo");
}

void test_zorv_map_and_list(TestRunner& tr) {
    crdt::ZorvMap m1(1);
    crdt::ZorvMap m2(2);

    m1.set("title", "Draft");
    m2.set("title", "Final");
    m1.set("theme", "dark");
    m2.erase("theme");

    auto d1 = crdt::codec::encode_map_delta(m1);
    auto d2 = crdt::codec::encode_map_delta(m2);
    CHECK(tr, crdt::codec::apply_map_delta(m1, d2));
    CHECK(tr, crdt::codec::apply_map_delta(m2, d1));

    CHECK(tr, m1.get("title") == m2.get("title"));
    CHECK(tr, m1.get("title").value_or("") == "Final");
    CHECK(tr, !m1.has("theme"));
    CHECK(tr, !m2.has("theme"));

    crdt::ZorvList l1(1);
    crdt::ZorvList l2(2);
    l1.insert(0, "alpha");
    l1.insert(1, "gamma");
    auto ld1 = crdt::codec::encode_list_delta(l1);
    CHECK(tr, crdt::codec::apply_list_delta(l2, ld1));

    l1.insert(1, "beta");
    l2.insert(1, "BETA");
    auto ld1_b = crdt::codec::encode_list_delta(l1);
    auto ld2_b = crdt::codec::encode_list_delta(l2);
    CHECK(tr, crdt::codec::apply_list_delta(l1, ld2_b));
    CHECK(tr, crdt::codec::apply_list_delta(l2, ld1_b));
    CHECK(tr, l1.items() == l2.items());
    CHECK(tr, l1.size() == 4);

    crdt::ZorvList col(1);
    uint64_t c1 = 1ULL;
    uint64_t mult = 11400714819323198485ULL;
    uint64_t inv = mult;
    for (int i = 0; i < 6; ++i) {
        inv *= 2ULL - mult * inv;
    }
    uint64_t c2 = ((c1 * mult) ^ 1ULL) * inv;
    CHECK(tr, col.integrate(crdt::ListOp{crdt::ListOp::Kind::Insert, ItemId{c1, 0}, std::nullopt, std::nullopt, "first"}));
    CHECK(tr, col.integrate(crdt::ListOp{crdt::ListOp::Kind::Insert, ItemId{c2, 1}, std::nullopt, std::nullopt, "second"}));
    CHECK(tr, col.size() == 2);

    crdt::ZorvList prep_src(1);
    prep_src.insert(0, "A");
    prep_src.insert(0, "B");
    auto prep_delta = crdt::codec::encode_list_delta(prep_src);
    crdt::ZorvList prep_dst(2);
    CHECK(tr, crdt::codec::apply_list_delta(prep_dst, prep_delta));
    CHECK(tr, prep_dst.items() == prep_src.items());
    CHECK(tr, prep_dst.size() == 2);

    crdt::ZorvList base(1);
    auto x = base.insert(0, "X");
    auto y = base.insert(1, "Y");
    crdt::ZorvList lp1(1);
    crdt::ZorvList lp2(2);
    crdt::ZorvList lp3(3);
    lp1.integrate(x);
    lp1.integrate(y);
    lp2.integrate(x);
    lp2.integrate(y);
    lp3.integrate(x);
    lp3.integrate(y);
    auto q = lp1.insert(1, "Q");
    auto p_op = lp2.insert(1, "P");
    lp3.integrate(q);
    auto r = lp3.insert(1, "R");
    crdt::ZorvList peer_a(10);
    crdt::ZorvList peer_b(11);
    peer_a.integrate(r);
    peer_a.integrate(p_op);
    peer_a.integrate(q);
    peer_a.integrate(y);
    peer_a.integrate(x);
    peer_b.integrate(x);
    peer_b.integrate(y);
    peer_b.integrate(q);
    peer_b.integrate(r);
    peer_b.integrate(p_op);
    CHECK(tr, peer_a.pending_count() == 0);
    CHECK(tr, peer_b.pending_count() == 0);
    CHECK(tr, peer_a.items() == peer_b.items());
    std::vector<std::string> expected_order{"X", "R", "Q", "P", "Y"};
    CHECK(tr, peer_a.items() == expected_order);
}

void test_rich_text_marks(TestRunner& tr) {
    YataDoc p1(1);
    Operation ins = p1.local_insert(0, "abcdef");
    crdt::MarkSet ms1(1);
    ms1.add_mark(ItemId{ins.id.client_id, 1}, ItemId{ins.id.client_id, 4}, "bold", "true");

    p1.local_insert(0, "XX");
    p1.local_delete(3, 1);

    auto spans = ms1.resolve(p1);
    CHECK(tr, spans.size() == 1);
    CHECK(tr, spans[0].attr == "bold");
    CHECK(tr, spans[0].start_index == 3);
    CHECK(tr, spans[0].end_index == 6);

    crdt::MarkSet ms2(2);
    auto mbytes = crdt::codec::encode_marks_delta(ms1);
    CHECK(tr, crdt::codec::apply_marks_delta(ms2, mbytes));
    CHECK(tr, ms2.resolve(p1) == spans);

    crdt::MarkSet mt1(1);
    crdt::MarkSet mt2(2);
    crdt::MarkOp ma{ItemId{5, 0}, ItemId{1, 0}, ItemId{1, 2}, "bold", "A", 10, true};
    crdt::MarkOp mb{ItemId{5, 1}, ItemId{1, 0}, ItemId{1, 2}, "bold", "B", 10, true};
    mt1.integrate(ma);
    mt1.integrate(mb);
    mt2.integrate(mb);
    mt2.integrate(ma);
    CHECK(tr, mt1.all_ops()[0].value == "B");
    CHECK(tr, mt2.all_ops()[0].value == "B");
}

void test_mark_range_splitting(TestRunner& tr) {
    using crdt::ResolvedMark;

    YataDoc doc(1);
    doc.local_insert(0, "abcdefgh");
    crdt::MarkSet marks(1);
    marks.add_mark(ItemId{1, 1}, ItemId{1, 5}, "bold", "true");
    marks.add_mark(ItemId{1, 3}, ItemId{1, 7}, "italic", "true");
    marks.add_mark(ItemId{1, 2}, ItemId{1, 4}, "link", "https://a.test");
    marks.add_mark(ItemId{1, 4}, ItemId{1, 6}, "link", "https://b.test");
    std::vector<ResolvedMark> overlapping{
        ResolvedMark{1, 6, "bold", "true"},
        ResolvedMark{2, 4, "link", "https://a.test"},
        ResolvedMark{3, 8, "italic", "true"},
        ResolvedMark{4, 7, "link", "https://b.test"},
    };
    CHECK(tr, marks.resolve(doc) == overlapping);

    crdt::MarkSet split(1);
    split.add_mark(ItemId{1, 0}, ItemId{1, 7}, "bold", "true");
    split.remove_mark(ItemId{1, 3}, ItemId{1, 4}, "bold");
    std::vector<ResolvedMark> split_expected{
        ResolvedMark{0, 3, "bold", "true"},
        ResolvedMark{5, 8, "bold", "true"},
    };
    CHECK(tr, split.resolve(doc) == split_expected);

    crdt::MarkSet merged(1);
    merged.add_mark(ItemId{1, 0}, ItemId{1, 3}, "bold", "true");
    merged.add_mark(ItemId{1, 2}, ItemId{1, 5}, "bold", "true");
    std::vector<ResolvedMark> merged_expected{ResolvedMark{0, 6, "bold", "true"}};
    CHECK(tr, merged.resolve(doc) == merged_expected);

    YataDoc boundary(1);
    boundary.local_insert(0, "abcde");
    crdt::MarkSet boundary_marks(1);
    boundary_marks.add_mark(ItemId{1, 1}, ItemId{1, 3}, "bold", "true");
    boundary.local_insert(1, "X");
    boundary.local_insert(5, "Y");
    std::vector<ResolvedMark> boundary_expected{ResolvedMark{2, 5, "bold", "true"}};
    CHECK(tr, boundary.get_text() == "aXbcdYe");
    CHECK(tr, boundary_marks.resolve(boundary) == boundary_expected);
    boundary.local_insert(3, "Z");
    boundary_expected = {ResolvedMark{2, 6, "bold", "true"}};
    CHECK(tr, boundary.get_text() == "aXbZcdYe");
    CHECK(tr, boundary_marks.resolve(boundary) == boundary_expected);

    YataDoc deleted(1);
    deleted.local_insert(0, "abcdef");
    crdt::MarkSet deleted_marks(1);
    deleted_marks.add_mark(ItemId{1, 1}, ItemId{1, 4}, "bold", "true");
    deleted.local_delete(1, 1);
    deleted.local_delete(3, 1);
    std::vector<ResolvedMark> deleted_expected{ResolvedMark{1, 3, "bold", "true"}};
    CHECK(tr, deleted.get_text() == "acdf");
    CHECK(tr, deleted_marks.resolve(deleted) == deleted_expected);

    crdt::MarkSet invalid(1);
    invalid.add_mark(ItemId{1, 5}, ItemId{1, 2}, "bold", "true");
    invalid.add_mark(ItemId{9, 0}, ItemId{9, 1}, "italic", "true");
    invalid.add_mark(ItemId{1, 2}, ItemId{1, 2}, "link", "https://c.test");
    std::vector<ResolvedMark> invalid_expected{ResolvedMark{2, 3, "link", "https://c.test"}};
    CHECK(tr, invalid.resolve(doc) == invalid_expected);
}

void test_mark_concurrent_convergence(TestRunner& tr) {
    using crdt::ResolvedMark;

    YataDoc p1(1);
    Operation base = p1.local_insert(0, "abcdefgh");
    YataDoc p2(2);
    CHECK(tr, p2.integrate(base));

    crdt::MarkSet ms1(1);
    ms1.add_mark(ItemId{1, 1}, ItemId{1, 6}, "bold", "true");
    ms1.add_mark(ItemId{1, 3}, ItemId{1, 7}, "italic", "true");

    crdt::MarkSet ms2(2);
    for (const auto& op : ms1.all_ops()) {
        ms2.integrate(op);
    }
    ms2.add_mark(ItemId{1, 2}, ItemId{1, 5}, "link", "https://a.test");
    ms2.remove_mark(ItemId{1, 3}, ItemId{1, 4}, "bold");

    Operation insert = p1.local_insert(4, "XX");
    auto deletes = p2.local_delete(2, 1);
    CHECK(tr, deletes.size() == 1);

    std::vector<crdt::MarkOp> mark_ops = ms2.all_ops();
    std::vector<ResolvedMark> expected{
        ResolvedMark{1, 2, "bold", "true"},
        ResolvedMark{2, 7, "link", "https://a.test"},
        ResolvedMark{2, 9, "italic", "true"},
        ResolvedMark{6, 8, "bold", "true"},
    };

    std::mt19937_64 rng(20261226ULL);
    for (int trial = 0; trial < 20; ++trial) {
        std::vector<Operation> doc_ops{base, insert, deletes[0]};
        std::vector<crdt::MarkOp> shuffled_marks = mark_ops;
        std::shuffle(doc_ops.begin(), doc_ops.end(), rng);
        std::shuffle(shuffled_marks.begin(), shuffled_marks.end(), rng);

        YataDoc replica(static_cast<uint64_t>(100 + trial));
        for (const auto& op : doc_ops) {
            replica.integrate(op);
        }
        crdt::MarkSet replica_marks(static_cast<uint64_t>(100 + trial));
        for (const auto& op : shuffled_marks) {
            replica_marks.integrate(op);
        }
        CHECK(tr, replica.get_text() == "abdXXefgh");
        CHECK(tr, replica.get_stats().pending_ops == 0);
        CHECK(tr, replica_marks.resolve(replica) == expected);
    }
}

void test_compact_snapshot_pruning(TestRunner& tr) {
    YataDoc doc(1);
    doc.local_insert(0, "hello ");
    doc.local_insert(6, "temporary ");
    doc.local_insert(16, "world");
    doc.local_delete(6, 10);

    DocStats before = doc.get_stats();
    CHECK(tr, doc.get_text() == "hello world");
    CHECK(tr, before.tombstone_chars == 10);

    std::vector<uint8_t> snap = doc.compact_snapshot_at(doc.get_state_vector());
    YataDoc restored(2);
    CHECK(tr, restored.apply_compact_snapshot(snap));

    DocStats after = restored.get_stats();
    CHECK(tr, restored.get_text() == "hello world");
    CHECK(tr, after.tombstone_chars == 0);
    CHECK(tr, after.active_chars == 11);
    CHECK(tr, restored.get_state_vector() == doc.get_state_vector());

    YataDoc non_empty(3);
    non_empty.local_insert(0, "existing");
    CHECK(tr, !non_empty.apply_compact_snapshot(snap));
    CHECK(tr, non_empty.get_text() == "existing");

    crdt::MarkSet ms(1);
    ms.add_mark(ItemId{1, 6}, ItemId{1, 15}, "strike", "true");
    CHECK(tr, ms.resolve(restored).empty());
    CHECK(tr, ms.prune_missing(restored) == 1);

    YataDoc pre(1);
    pre.local_insert(0, "world");
    pre.local_insert(0, "hello ");
    auto pre_snap = pre.compact_snapshot();
    YataDoc post(2);
    CHECK(tr, post.apply_compact_snapshot(pre_snap));
    CHECK(tr, post.get_text() == "hello world");
    CHECK(tr, post.index_of_item(ItemId{1, 0}).has_value());

    YataDoc third(3);
    auto post_delta = crdt::codec::encode_delta(post, StateVector{});
    CHECK(tr, crdt::codec::apply_delta(third, post_delta));
    CHECK(tr, third.get_text() == "hello world");

    Operation remote_after = pre.local_insert(11, "!");
    Operation local_after = post.local_insert(5, ",");
    CHECK(tr, post.integrate(remote_after));
    CHECK(tr, pre.integrate(local_after));
    CHECK(tr, post.get_stats().pending_ops == 0);
    CHECK(tr, pre.get_stats().pending_ops == 0);
    CHECK(tr, post.get_text() == "hello, world!");
    CHECK(tr, pre.get_text() == "hello, world!");
}

void test_tombstone_compaction_frontier_gate(TestRunner& tr) {
    YataDoc doc(1);
    doc.local_insert(0, "hello ");
    doc.local_insert(6, "temporary ");
    doc.local_insert(16, "world");
    doc.local_delete(6, 10);

    CHECK(tr, doc.compact_tombstones(StateVector{}) == 0);
    CHECK(tr, doc.compact_tombstones(std::vector<StateVector>{}) == 0);
    CHECK(tr, doc.get_stats().tombstone_chars == 10);
    CHECK(tr, doc.get_stats().compacted_chars == 0);

    StateVector partial;
    partial.update(1, 10);
    StateVector full = doc.get_state_vector();
    CHECK(tr, doc.compact_tombstones(std::vector<StateVector>{full, StateVector{}}) == 0);
    CHECK(tr, YataDoc::common_frontier(std::vector<StateVector>{full, partial}) == partial);
    CHECK(tr, doc.compact_tombstones(std::vector<StateVector>{full, partial}) == 5);
    CHECK(tr, doc.get_text() == "hello world");
    CHECK(tr, doc.get_stats().tombstone_chars == 5);
    CHECK(tr, doc.get_stats().compacted_chars == 5);
    CHECK(tr, doc.compact_tombstones(partial) == 0);
    CHECK(tr, doc.compact_tombstones(full) == 5);
    CHECK(tr, doc.get_stats().tombstone_chars == 0);
    CHECK(tr, doc.get_stats().compacted_chars == 10);
    CHECK(tr, doc.compact_tombstones(full) == 0);
    CHECK(tr, doc.get_state_vector() == full);
    CHECK(tr, doc.get_stats().pending_ops == 0);
}

void test_tombstone_compaction_preserves_sec(TestRunner& tr) {
    YataDoc compacted(1);
    Operation base = compacted.local_insert(0, "abc");
    YataDoc peer(2);
    CHECK(tr, peer.integrate(base));
    Operation concurrent = peer.local_insert(1, "X");
    std::vector<Operation> deletes = compacted.local_delete(1, 1);
    CHECK(tr, deletes.size() == 1);
    CHECK(tr, compacted.compact_tombstones(compacted.get_state_vector()) == 1);
    CHECK(tr, compacted.integrate(concurrent));
    CHECK(tr, peer.integrate(deletes[0]));
    CHECK(tr, compacted.get_text() == peer.get_text());
    CHECK(tr, compacted.get_stats().pending_ops == 0);
    CHECK(tr, peer.get_stats().pending_ops == 0);

    CHECK(tr, !compacted.integrate(base));
    CHECK(tr, !compacted.integrate(deletes[0]));
    CHECK(tr, compacted.get_text() == peer.get_text());
    CHECK(tr, compacted.collect_deletes().size() == 1);
    CHECK(tr, compacted.collect_deletes()[0].delete_len == 1);
    CHECK(tr, compacted.index_of_item(ItemId{1, 1}).has_value());
    CHECK(tr, !compacted.is_item_active(ItemId{1, 1}));

    Operation anchored;
    anchored.id = ItemId{3, 0};
    anchored.left_origin = ItemId{1, 1};
    anchored.right_origin = ItemId{1, 2};
    anchored.text = "Y";
    YataDoc reference(4);
    CHECK(tr, reference.integrate(base));
    CHECK(tr, reference.integrate(concurrent));
    CHECK(tr, reference.integrate(deletes[0]));
    CHECK(tr, compacted.integrate(anchored));
    CHECK(tr, reference.integrate(anchored));
    CHECK(tr, compacted.get_text() == reference.get_text());
    CHECK(tr, compacted.get_stats().pending_ops == 0);

    YataDoc fresh(5);
    CHECK(tr, crdt::codec::apply_delta(
        fresh,
        crdt::codec::encode_delta(compacted, StateVector{})
    ));
    CHECK(tr, fresh.get_text() == compacted.get_text());
    CHECK(tr, fresh.get_state_vector() == compacted.get_state_vector());
    CHECK(tr, fresh.get_stats().pending_ops == 0);

    YataDoc restored(6);
    CHECK(tr, restored.apply_compact_snapshot(compacted.compact_snapshot_at(StateVector{})));
    CHECK(tr, restored.get_text() == compacted.get_text());
    CHECK(tr, restored.get_state_vector() == compacted.get_state_vector());

    YataDoc overlap(1);
    overlap.local_insert(0, "abcdef");
    overlap.local_delete(1, 3);
    CHECK(tr, overlap.compact_tombstones(overlap.get_state_vector()) == 3);
    Operation wider_delete;
    wider_delete.kind = Operation::Kind::Delete;
    wider_delete.id = ItemId{1, 2};
    wider_delete.delete_len = 3;
    CHECK(tr, overlap.integrate(wider_delete));
    CHECK(tr, overlap.get_text() == "af");
    CHECK(tr, overlap.get_stats().pending_ops == 0);

    YataDoc undo_doc(1);
    crdt::UndoManager undo(undo_doc);
    undo.local_insert(0, "keep drop keep");
    undo.local_delete(5, 4);
    CHECK(tr, undo_doc.compact_tombstones(undo_doc.get_state_vector()) == 4);
    CHECK(tr, !undo.undo().empty());
    CHECK(tr, undo_doc.get_text() == "keep drop keep");
    CHECK(tr, !undo.redo().empty());
    CHECK(tr, undo_doc.get_text() == "keep  keep");
}

void test_fuzz_tombstone_compaction_convergence(TestRunner& tr) {
    std::mt19937_64 rng(0xC0427AULL);
    constexpr size_t kPeers = 4;
    constexpr size_t kSteps = 1600;
    std::vector<std::unique_ptr<YataDoc>> docs;
    for (size_t i = 0; i < kPeers; ++i) {
        docs.push_back(std::make_unique<YataDoc>(static_cast<uint64_t>(i + 1)));
    }
    std::vector<Operation> all_ops;
    size_t total_collected = 0;

    auto sync_all = [&] {
        std::vector<Operation> shuffled = all_ops;
        std::shuffle(shuffled.begin(), shuffled.end(), rng);
        for (const Operation& op : shuffled) {
            for (auto& doc : docs) {
                doc->integrate(op);
            }
        }
    };

    for (size_t step = 0; step < kSteps; ++step) {
        size_t peer = static_cast<size_t>(rng() % kPeers);
        size_t active = docs[peer]->get_stats().active_chars;
        if (active == 0 || (rng() % 100) < 60) {
            size_t index = active == 0 ? 0 : static_cast<size_t>(rng() % (active + 1));
            size_t len = 1 + static_cast<size_t>(rng() % 4);
            std::string text;
            for (size_t i = 0; i < len; ++i) {
                text.push_back(static_cast<char>('a' + static_cast<int>(rng() % 26)));
            }
            all_ops.push_back(docs[peer]->local_insert(index, text));
        } else {
            size_t index = static_cast<size_t>(rng() % active);
            size_t len = 1 + static_cast<size_t>(
                rng() % std::min<size_t>(active - index, 4)
            );
            std::vector<Operation> deletes = docs[peer]->local_delete(index, len);
            all_ops.insert(all_ops.end(), deletes.begin(), deletes.end());
        }

        if ((step + 1) % 100 == 0) {
            sync_all();
            std::vector<StateVector> frontiers;
            for (const auto& doc : docs) {
                frontiers.push_back(doc->get_state_vector());
                CHECK(tr, doc->get_text() == docs[0]->get_text());
                CHECK(tr, doc->get_stats().pending_ops == 0);
            }
            for (auto& doc : docs) {
                std::string before = doc->get_text();
                total_collected += doc->compact_tombstones(frontiers);
                CHECK(tr, doc->get_text() == before);
            }
        }
    }

    sync_all();
    std::vector<StateVector> frontiers;
    for (const auto& doc : docs) {
        frontiers.push_back(doc->get_state_vector());
    }
    for (auto& doc : docs) {
        total_collected += doc->compact_tombstones(frontiers);
        CHECK(tr, doc->get_stats().tombstone_chars == 0);
        CHECK(tr, doc->get_stats().pending_ops == 0);
        CHECK(tr, doc->get_text() == docs[0]->get_text());
        CHECK(tr, doc->get_state_vector() == docs[0]->get_state_vector());
    }
    CHECK(tr, total_collected > 0);

    YataDoc reference(99);
    std::vector<Operation> shuffled = all_ops;
    std::shuffle(shuffled.begin(), shuffled.end(), rng);
    for (const Operation& op : shuffled) {
        reference.integrate(op);
    }
    CHECK(tr, reference.get_text() == docs[0]->get_text());
    CHECK(tr, reference.get_state_vector() == docs[0]->get_state_vector());
    CHECK(tr, reference.get_stats().pending_ops == 0);

    YataDoc fresh(100);
    CHECK(tr, crdt::codec::apply_delta(
        fresh,
        crdt::codec::encode_delta(*docs[0], StateVector{})
    ));
    CHECK(tr, fresh.get_text() == docs[0]->get_text());
    CHECK(tr, fresh.get_state_vector() == docs[0]->get_state_vector());
    CHECK(tr, fresh.get_stats().pending_ops == 0);
}

void test_fuzz_undo_and_list_convergence(TestRunner& tr) {
    std::mt19937_64 rng(0x5A07F00DULL);
    constexpr size_t kPeers = 3;
    constexpr size_t kSteps = 600;

    std::vector<std::unique_ptr<YataDoc>> docs;
    std::vector<std::unique_ptr<crdt::UndoManager>> undos;
    std::vector<std::unique_ptr<crdt::ZorvList>> lists;
    for (size_t i = 0; i < kPeers; ++i) {
        docs.push_back(std::make_unique<YataDoc>(static_cast<uint64_t>(i + 1)));
        undos.push_back(std::make_unique<crdt::UndoManager>(*docs.back()));
        lists.push_back(std::make_unique<crdt::ZorvList>(static_cast<uint64_t>(i + 1)));
    }

    std::vector<Operation> all_doc_ops;
    std::vector<crdt::ListOp> all_list_ops;

    for (size_t step = 0; step < kSteps; ++step) {
        size_t p = static_cast<size_t>(rng() % kPeers);
        size_t action = static_cast<size_t>(rng() % 100);
        size_t active = docs[p]->get_stats().active_chars;

        if (action < 55 || active == 0) {
            size_t idx = active == 0 ? 0 : static_cast<size_t>(rng() % (active + 1));
            std::string txt(1, static_cast<char>('a' + static_cast<int>(rng() % 26)));
            all_doc_ops.push_back(undos[p]->local_insert(idx, txt));
        } else if (action < 75) {
            size_t idx = static_cast<size_t>(rng() % active);
            auto dels = undos[p]->local_delete(idx, 1);
            for (const auto& d : dels) {
                all_doc_ops.push_back(d);
            }
        } else if (action < 90 && undos[p]->can_undo()) {
            auto uops = undos[p]->undo();
            for (const auto& u : uops) {
                all_doc_ops.push_back(u);
            }
        } else if (undos[p]->can_redo()) {
            auto rops = undos[p]->redo();
            for (const auto& r : rops) {
                all_doc_ops.push_back(r);
            }
        }

        size_t list_len = lists[p]->size();
        if (list_len == 0 || (rng() % 100) < 75) {
            size_t idx = list_len == 0 ? 0 : static_cast<size_t>(rng() % (list_len + 1));
            all_list_ops.push_back(lists[p]->insert(idx, "item_" + std::to_string(step)));
        } else {
            size_t idx = static_cast<size_t>(rng() % list_len);
            auto del = lists[p]->erase(idx);
            if (del.has_value()) {
                all_list_ops.push_back(*del);
            }
        }

        if ((step % 40) == 0) {
            for (const auto& op : all_doc_ops) {
                for (size_t q = 0; q < kPeers; ++q) {
                    docs[q]->integrate(op);
                }
            }
            for (const auto& lop : all_list_ops) {
                for (size_t q = 0; q < kPeers; ++q) {
                    lists[q]->integrate(lop);
                }
            }
        }
    }

    for (const auto& op : all_doc_ops) {
        for (size_t q = 0; q < kPeers; ++q) {
            docs[q]->integrate(op);
        }
    }
    for (const auto& lop : all_list_ops) {
        for (size_t q = 0; q < kPeers; ++q) {
            lists[q]->integrate(lop);
        }
    }

    const std::string ref_doc = docs[0]->get_text();
    const auto ref_list = lists[0]->items();
    for (size_t q = 1; q < kPeers; ++q) {
        CHECK(tr, docs[q]->get_text() == ref_doc);
        CHECK(tr, lists[q]->items() == ref_list);
    }

    auto undo_blob = undos[0]->serialize();
    YataDoc restored_doc(99);
    CHECK(tr, crdt::codec::apply_delta(restored_doc, crdt::codec::encode_delta(*docs[0], StateVector{})));
    crdt::UndoManager restored_undo(restored_doc);
    CHECK(tr, restored_undo.deserialize(undo_blob));
    CHECK(tr, restored_undo.can_undo() == undos[0]->can_undo());
    CHECK(tr, restored_undo.can_redo() == undos[0]->can_redo());
}

void test_undo_redo_binary_merge_fuzz(TestRunner& tr) {
    constexpr size_t kPeers = 4;
    constexpr size_t kSteps = 400;
    const uint64_t seeds[] = {
        0x5A07F00DULL, 0xC0FFEE11ULL, 0xBADC0DE5ULL, 0xFEEDFACEULL,
        0x12345678ULL, 0x9E3779B9ULL, 0xA5A5A5A5ULL, 0x0BADF00DULL,
    };

    size_t total_undos = 0;
    size_t total_redos = 0;
    size_t total_binary_merges = 0;

    for (uint64_t seed : seeds) {
        std::mt19937_64 rng(seed);
        std::vector<std::unique_ptr<YataDoc>> docs;
        std::vector<std::unique_ptr<crdt::UndoManager>> undos;
        for (size_t i = 0; i < kPeers; ++i) {
            docs.push_back(std::make_unique<YataDoc>(static_cast<uint64_t>(i + 1)));
            undos.push_back(std::make_unique<crdt::UndoManager>(*docs.back()));
        }

        struct PendingDelta {
            size_t target;
            std::vector<uint8_t> bytes;
        };
        std::vector<PendingDelta> in_flight;

        auto queue_binary_merge = [&](size_t source, size_t target) {
            auto wire_sv = crdt::codec::encode_state_vector(docs[target]->get_state_vector());
            auto remote_sv = crdt::codec::decode_state_vector(wire_sv);
            CHECK(tr, remote_sv.has_value());
            if (!remote_sv.has_value()) {
                return;
            }
            in_flight.push_back(PendingDelta{target, crdt::codec::encode_delta(*docs[source], *remote_sv)});
        };

        auto deliver_some = [&] {
            std::shuffle(in_flight.begin(), in_flight.end(), rng);
            size_t deliver = in_flight.empty() ? 0 : static_cast<size_t>(rng() % (in_flight.size() + 1));
            for (size_t i = 0; i < deliver; ++i) {
                CHECK(tr, crdt::codec::apply_delta(*docs[in_flight[i].target], in_flight[i].bytes));
                ++total_binary_merges;
                if ((rng() % 4) == 0) {
                    CHECK(tr, crdt::codec::apply_delta(*docs[in_flight[i].target], in_flight[i].bytes));
                }
            }
            in_flight.erase(in_flight.begin(), in_flight.begin() + static_cast<std::ptrdiff_t>(deliver));
        };

        for (size_t step = 0; step < kSteps; ++step) {
            size_t peer = static_cast<size_t>(rng() % kPeers);
            size_t action = static_cast<size_t>(rng() % 100);
            size_t active = docs[peer]->get_stats().active_chars;

            if (action < 45 || active == 0) {
                size_t index = active == 0 ? 0 : static_cast<size_t>(rng() % (active + 1));
                size_t len = 1 + static_cast<size_t>(rng() % 4);
                std::string text;
                for (size_t i = 0; i < len; ++i) {
                    text.push_back(static_cast<char>('a' + static_cast<int>(rng() % 26)));
                }
                undos[peer]->local_insert(index, text);
            } else if (action < 65) {
                size_t index = static_cast<size_t>(rng() % active);
                size_t len = 1 + static_cast<size_t>(rng() % std::min<size_t>(active - index, 4));
                undos[peer]->local_delete(index, len);
            } else if (action < 85 && undos[peer]->can_undo()) {
                if (!undos[peer]->undo().empty()) {
                    ++total_undos;
                }
            } else if (undos[peer]->can_redo()) {
                if (!undos[peer]->redo().empty()) {
                    ++total_redos;
                }
            }

            if ((step % 7) == 0) {
                size_t source = static_cast<size_t>(rng() % kPeers);
                size_t target = static_cast<size_t>(rng() % kPeers);
                if (source != target) {
                    queue_binary_merge(source, target);
                }
            }
            if ((step % 11) == 0) {
                deliver_some();
            }
        }

        for (const auto& pending : in_flight) {
            CHECK(tr, crdt::codec::apply_delta(*docs[pending.target], pending.bytes));
            ++total_binary_merges;
        }

        for (int round = 0; round < 4; ++round) {
            for (size_t source = 0; source < kPeers; ++source) {
                for (size_t target = 0; target < kPeers; ++target) {
                    if (source == target) {
                        continue;
                    }
                    auto delta = crdt::codec::encode_delta(*docs[source], docs[target]->get_state_vector());
                    CHECK(tr, crdt::codec::apply_delta(*docs[target], delta));
                    ++total_binary_merges;
                }
            }
        }

        const std::string reference = docs[0]->get_text();
        for (size_t peer = 1; peer < kPeers; ++peer) {
            CHECK(tr, docs[peer]->get_text() == reference);
            CHECK(tr, docs[peer]->get_state_vector() == docs[0]->get_state_vector());
            CHECK(tr, docs[peer]->get_stats().active_chars == docs[0]->get_stats().active_chars);
            CHECK(tr, docs[peer]->get_stats().pending_ops == 0);
        }
        CHECK(tr, docs[0]->get_stats().pending_ops == 0);

        YataDoc restored(99);
        CHECK(tr, crdt::codec::apply_delta(restored, crdt::codec::encode_delta(*docs[0], StateVector{})));
        CHECK(tr, restored.get_text() == reference);
        CHECK(tr, restored.get_state_vector() == docs[0]->get_state_vector());
        CHECK(tr, restored.get_stats().pending_ops == 0);
    }

    CHECK(tr, total_undos > 0);
    CHECK(tr, total_redos > 0);
    CHECK(tr, total_binary_merges > 0);
}

void test_zorv_list_50k_stress(TestRunner& tr) {
    auto t0 = std::chrono::steady_clock::now();
    crdt::ZorvList list(1);
    std::mt19937_64 rng(0x11575000ULL);
    size_t expected_len = 0;
    for (size_t i = 0; i < 50000; ++i) {
        if (expected_len == 0 || (rng() % 100) < 75) {
            size_t pos = expected_len == 0 ? 0 : static_cast<size_t>(rng() % (expected_len + 1));
            list.insert(pos, "v");
            ++expected_len;
        } else {
            size_t pos = static_cast<size_t>(rng() % expected_len);
            CHECK(tr, list.erase(pos).has_value());
            --expected_len;
        }
    }
    auto ms = std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now() - t0).count();
    CHECK(tr, list.size() == expected_len);
    CHECK(tr, ms < 2000);
}

void test_incremental_delta_compactness_and_roundtrip(TestRunner& tr) {
    constexpr uint64_t kClientA = 0xA1B2C3D4E5F60001ULL;
    constexpr uint64_t kClientB = 0xA1B2C3D4E5F60002ULL;
    constexpr uint64_t kClientC = 0xA1B2C3D4E5F60003ULL;

    YataDoc a(kClientA);
    YataDoc b(kClientB);
    YataDoc c(kClientC);

    for (size_t i = 0; i < 200; ++i) {
        a.local_insert(a.get_stats().active_chars, "a");
        if (i % 5 == 0) {
            a.local_insert(0, "p");
        }
    }
    auto full_a = crdt::codec::encode_delta(a, StateVector{});
    CHECK(tr, full_a.size() >= 2);
    CHECK(tr, full_a[8] == crdt::codec::kCodecVersion);
    CHECK(tr, full_a[9] == static_cast<uint8_t>(crdt::codec::ContainerTag::DocDelta));

    std::vector<Operation> missing = a.collect_missing_inserts(StateVector{});
    size_t legacy_bytes = 2;
    for (const auto& op : missing) {
        legacy_bytes += crdt::codec::encode_operation(op).size();
    }
    CHECK(tr, full_a.size() < legacy_bytes);

    CHECK(tr, crdt::codec::apply_delta(b, full_a));
    CHECK(tr, b.get_text() == a.get_text());
    CHECK(tr, b.get_state_vector() == a.get_state_vector());

    for (size_t i = 0; i < 40; ++i) {
        a.local_insert(a.get_stats().active_chars / 2, "x");
    }
    a.local_delete(10, 15);
    a.local_delete(40, 12);

    auto inc_ab = crdt::codec::encode_delta(a, b.get_state_vector());
    CHECK(tr, inc_ab.size() < full_a.size());
    CHECK(tr, crdt::codec::apply_delta(b, inc_ab));
    CHECK(tr, b.get_text() == a.get_text());
    CHECK(tr, b.get_state_vector() == a.get_state_vector());

    std::mt19937_64 rng(0xDE17A84ULL);
    for (size_t round = 0; round < 30; ++round) {
        for (YataDoc* d : {&a, &b, &c}) {
            size_t len = d->get_stats().active_chars;
            if (len == 0 || (rng() % 100) < 75) {
                size_t pos = len == 0 ? 0 : static_cast<size_t>(rng() % (len + 1));
                std::string s(1 + static_cast<size_t>(rng() % 4), static_cast<char>('a' + static_cast<int>(rng() % 26)));
                d->local_insert(pos, s);
            } else {
                size_t pos = static_cast<size_t>(rng() % len);
                size_t del_len = 1 + static_cast<size_t>(rng() % std::min<size_t>(4, len - pos));
                d->local_delete(pos, del_len);
            }
        }
        auto d_ab = crdt::codec::encode_delta(a, b.get_state_vector());
        auto d_bc = crdt::codec::encode_delta(b, c.get_state_vector());
        auto d_ca = crdt::codec::encode_delta(c, a.get_state_vector());
        CHECK(tr, crdt::codec::apply_delta(b, d_ab));
        CHECK(tr, crdt::codec::apply_delta(c, d_bc));
        CHECK(tr, crdt::codec::apply_delta(a, d_ca));
    }

    auto sync = [&](YataDoc& src, YataDoc& dst) {
        auto d = crdt::codec::encode_delta(src, dst.get_state_vector());
        CHECK(tr, crdt::codec::apply_delta(dst, d));
        CHECK(tr, crdt::codec::apply_delta(dst, d));
    };
    sync(a, b);
    sync(b, c);
    sync(c, a);
    sync(a, b);

    CHECK(tr, a.get_text() == b.get_text());
    CHECK(tr, b.get_text() == c.get_text());
    CHECK(tr, a.get_state_vector() == b.get_state_vector());
    CHECK(tr, b.get_state_vector() == c.get_state_vector());
    CHECK(tr, a.get_stats().pending_ops == 0);
    CHECK(tr, b.get_stats().pending_ops == 0);
    CHECK(tr, c.get_stats().pending_ops == 0);
}

void test_incremental_delta_malformed_fuzz(TestRunner& tr) {
    YataDoc baseline(1);
    baseline.local_insert(0, "seed");
    const std::string seed_text = baseline.get_text();

    auto check_rejected = [&](const std::vector<uint8_t>& bad) {
        YataDoc doc(2);
        doc.local_insert(0, "seed");
        CHECK(tr, !crdt::codec::apply_delta(doc, bad));
        CHECK(tr, doc.get_text() == seed_text);
    };

    check_rejected({0x01, 0x01});
    check_rejected({0x01, 0x01, 0x02, 0x05, 0x00, 0x00, 0x00});
    check_rejected({0x01, 0x01, 0x01, 0x05, 0x01, 0x01, 0x01, 0x00, 0x00, 0x01, 'a', 0x00});
    check_rejected({0x01, 0x01, 0x01, 0x05, 0x01, 0x00, 0x00, 0x00, 0x00});
    check_rejected({0x01, 0x01, 0x01, 0x05, 0x01, 0x00, 0x01, 0x00, 0x02, 0x01, 'a', 0x00});
    check_rejected({0x01, 0x01, 0x01, 0x05, 0x01, 0x00, 0x01, 0x00, 0x30, 0x01, 'a', 0x00});
    check_rejected({0x01, 0x01, 0x01, 0x05, 0x01, 0x00, 0x01, 0x00, 0x40, 0x01, 'a', 0x00});
    check_rejected({0x01, 0x01, 0x00, 0x00, 0x00, 0xFF});

    YataDoc src(42);
    src.local_insert(0, "hello world");
    src.local_delete(5, 6);
    auto valid = crdt::codec::encode_delta(src, StateVector{});
    for (size_t cut = 0; cut < valid.size(); ++cut) {
        std::vector<uint8_t> prefix(valid.begin(), valid.begin() + static_cast<ptrdiff_t>(cut));
        check_rejected(prefix);
    }
    auto trailing = valid;
    trailing.push_back(0x00);
    check_rejected(trailing);
}

void test_zorv_map_crdt_and_incremental_codec(TestRunner& tr) {
    using crdt::MapEntry;
    using crdt::ZorvMap;
    namespace codec = crdt::codec;

    ZorvMap a(1);
    ZorvMap b(2);

    a.set("title", "hello");
    a.set("author", "alice");
    a.set("draft", "true");
    CHECK(tr, a.size() == 3 && !a.empty());
    CHECK(tr, a.keys() == std::vector<std::string>({"author", "draft", "title"}));

    const auto full_delta = codec::encode_map_delta(a);
    uint32_t applied = 0;
    CHECK(tr, codec::apply_map_delta(b, full_delta, &applied) && applied == 3);
    CHECK(tr, b.active_entries() == a.active_entries());

    // Incremental delta after a single update should be strictly smaller than full delta
    const auto b_sv_bytes = codec::encode_map_state_vector(b.state_vector());
    const auto decoded_sv = codec::decode_map_state_vector(b_sv_bytes);
    CHECK(tr, decoded_sv.has_value() && *decoded_sv == b.state_vector());

    a.set("title", "hello-v2");
    const auto inc_delta = codec::encode_map_delta_since(a, *decoded_sv);
    const auto full_after = codec::encode_map_delta(a);
    CHECK(tr, inc_delta.size() < full_after.size());

    uint32_t inc_applied = 0;
    CHECK(tr, codec::apply_map_delta(b, inc_delta, &inc_applied) && inc_applied == 1);
    CHECK(tr, b.get("title") == std::optional<std::string>("hello-v2"));

    // Idempotent re-application changes nothing
    uint32_t replay_applied = 99;
    CHECK(tr, codec::apply_map_delta(b, inc_delta, &replay_applied) && replay_applied == 0);

    // Clear + tombstone compaction
    auto removed = a.clear();
    CHECK(tr, removed.size() == 3 && a.empty() && a.tombstone_count() == 3);
    CHECK(tr, b.merge(a) == 3 && b.empty());
    const uint64_t safe_ts = a.clock();
    CHECK(tr, a.compact_tombstones(safe_ts) == 3 && a.tombstone_count() == 0);

    // Deterministic tie-breaker when timestamp & client_id match (delete wins over active)
    ZorvMap t1(7), t2(7);
    MapEntry active_e{"k", "val", 10, 99, false};
    MapEntry deleted_e{"k", "", 10, 99, true};
    t1.integrate(active_e);
    t1.integrate(deleted_e);
    t2.integrate(deleted_e);
    t2.integrate(active_e);
    CHECK(tr, !t1.has("k") && !t2.has("k"));

    // Malformed / truncated binary payloads must fail closed without mutating target map
    ZorvMap clean(3);
    clean.set("safe", "1");
    for (size_t cut = 0; cut < full_delta.size(); ++cut) {
        std::vector<uint8_t> truncated(full_delta.begin(), full_delta.begin() + static_cast<std::ptrdiff_t>(cut));
        CHECK(tr, !codec::apply_map_delta(clean, truncated));
    }
    auto with_trailing = full_delta;
    with_trailing.push_back(0x42);
    CHECK(tr, !codec::apply_map_delta(clean, with_trailing));
    CHECK(tr, clean.size() == 1 && clean.get("safe") == std::optional<std::string>("1"));
}

void test_fuzz_zorv_map_concurrent_convergence(TestRunner& tr) {
    using crdt::ZorvMap;
    namespace codec = crdt::codec;

    constexpr size_t kPeers = 5;
    constexpr size_t kRounds = 400;
    std::mt19937_64 rng(0x5A012B166ULL);

    std::vector<ZorvMap> peers;
    peers.reserve(kPeers);
    for (size_t i = 0; i < kPeers; ++i) {
        peers.emplace_back(static_cast<uint64_t>(i + 1));
    }

    const std::vector<std::string> key_pool = {
        "k0", "k1", "k2", "k3", "k4", "k5", "k6", "k7", "k8", "k9", "meta:cursor", "meta:lease"
    };

    struct Packet {
        size_t to;
        std::vector<uint8_t> bytes;
    };
    std::vector<Packet> in_flight;

    for (size_t round = 0; round < kRounds; ++round) {
        const size_t actor = static_cast<size_t>(rng() % kPeers);
        const std::string& key = key_pool[static_cast<size_t>(rng() % key_pool.size())];
        const uint64_t op_roll = rng() % 20;

        if (op_roll < 12) {
            peers[actor].set(key, "v" + std::to_string(round) + "_p" + std::to_string(actor));
        } else if (op_roll < 18) {
            peers[actor].erase(key);
        } else {
            peers[actor].clear();
        }

        // Queue out-of-order and occasionally duplicated incremental deltas
        const size_t target = static_cast<size_t>(rng() % kPeers);
        if (target != actor) {
            auto sv_wire = codec::encode_map_state_vector(peers[target].state_vector());
            auto sv_opt = codec::decode_map_state_vector(sv_wire);
            CHECK(tr, sv_opt.has_value());
            auto delta = codec::encode_map_delta_since(peers[actor], *sv_opt);
            in_flight.push_back(Packet{target, delta});
            if ((rng() % 5) == 0) {
                in_flight.push_back(Packet{target, delta});
            }
        }

        if (!in_flight.empty() && (rng() % 2) == 0) {
            const size_t pick = static_cast<size_t>(rng() % in_flight.size());
            const auto pkt = in_flight[pick];
            in_flight[pick] = in_flight.back();
            in_flight.pop_back();
            CHECK(tr, codec::apply_map_delta(peers[pkt.to], pkt.bytes));
        }
    }

    // Drain remaining shuffled packets
    std::shuffle(in_flight.begin(), in_flight.end(), rng);
    for (const auto& pkt : in_flight) {
        CHECK(tr, codec::apply_map_delta(peers[pkt.to], pkt.bytes));
    }

    // Final star-topology incremental sync so all peers observe every update
    for (size_t i = 1; i < kPeers; ++i) {
        auto d = codec::encode_map_delta_since(peers[i], peers[0].state_vector());
        CHECK(tr, codec::apply_map_delta(peers[0], d));
    }
    for (size_t i = 1; i < kPeers; ++i) {
        auto d = codec::encode_map_delta_since(peers[0], peers[i].state_vector());
        CHECK(tr, codec::apply_map_delta(peers[i], d));
    }

    const auto expected_active = peers[0].active_entries();
    const auto expected_all = peers[0].all_entries();
    for (size_t i = 1; i < kPeers; ++i) {
        CHECK(tr, peers[i].active_entries() == expected_active);
        CHECK(tr, peers[i].all_entries() == expected_all);
        CHECK(tr, peers[i].size() == expected_active.size());
    }
}

void test_tombstone_gc_coalescing_and_reclaim(TestRunner& tr) {
    YataDoc a(1);
    YataDoc b(2);

    // Insert 400 chars, then delete in alternating chunks to fragment via split_block.
    std::string payload(400, 'x');
    a.local_insert(0, payload);
    for (size_t i = 0; i < 100; ++i) {
        a.local_delete(i * 2, 2);
    }
    a.local_delete(0, a.get_stats().active_chars);
    a.local_insert(0, "keep");

    // Before b has synced, common frontier is empty: GC must not compact anything.
    const StateVector empty_common = YataDoc::common_frontier({a.get_state_vector(), b.get_state_vector()});
    CHECK(tr, !a.can_compact_tombstones(empty_common));
    const auto pre_report = a.gc_tombstones({a.get_state_vector(), b.get_state_vector()});
    CHECK(tr, pre_report.compacted_chars == 0 && pre_report.coalesced_blocks == 0);

    // Sync b with a so both peers have observed all insertions and deletions.
    const auto delta = crdt::codec::encode_delta(a, b.get_state_vector());
    CHECK(tr, crdt::codec::apply_delta(b, delta));
    CHECK(tr, b.get_text() == "keep");

    const size_t blocks_before = a.get_stats().block_count;
    const StateVector safe_sv = YataDoc::common_frontier({a.get_state_vector(), b.get_state_vector()});
    CHECK(tr, a.can_compact_tombstones(safe_sv));

    const auto report_a = a.gc_tombstones({a.get_state_vector(), b.get_state_vector()});
    const auto report_b = b.gc_tombstones({a.get_state_vector(), b.get_state_vector()});
    CHECK(tr, report_a.compacted_chars == 400);
    CHECK(tr, report_a.reclaimed_bytes == 400);
    CHECK(tr, report_a.coalesced_blocks > 0);
    CHECK(tr, report_a.remaining_blocks < blocks_before);
    CHECK(tr, report_a.remaining_tombstone_chars == 0);
    CHECK(tr, report_b.compacted_chars == 400);
    CHECK(tr, !a.can_compact_tombstones(safe_sv));
    CHECK(tr, a.get_text() == "keep" && b.get_text() == "keep");
    CHECK(tr, a.get_state_vector().entries() == b.get_state_vector().entries());

    // Subsequent edits after GC still converge cleanly.
    a.local_insert(4, "-after-gc");
    b.local_insert(0, "pre-");
    const auto d_ab = crdt::codec::encode_delta(a, b.get_state_vector());
    const auto d_ba = crdt::codec::encode_delta(b, a.get_state_vector());
    CHECK(tr, crdt::codec::apply_delta(b, d_ab));
    CHECK(tr, crdt::codec::apply_delta(a, d_ba));
    CHECK(tr, a.get_text() == b.get_text());
    CHECK(tr, a.get_text() == "pre-keep-after-gc");
}

void test_fuzz_tombstone_gc_concurrent_resplits(TestRunner& tr) {
    constexpr size_t kPeers = 4;
    constexpr size_t kRounds = 250;
    std::mt19937_64 rng(0x159C049AC7ULL);

    std::vector<std::unique_ptr<YataDoc>> peers;
    peers.reserve(kPeers);
    for (size_t i = 0; i < kPeers; ++i) {
        peers.push_back(std::make_unique<YataDoc>(static_cast<uint64_t>(i + 1)));
    }

    size_t total_compacted = 0;
    size_t total_coalesced = 0;

    for (size_t round = 0; round < kRounds; ++round) {
        const size_t actor = static_cast<size_t>(rng() % kPeers);
        const size_t cur_len = peers[actor]->get_stats().active_chars;
        if (cur_len == 0 || (rng() % 3) != 0) {
            const size_t pos = cur_len == 0 ? 0 : static_cast<size_t>(rng() % (cur_len + 1));
            const size_t len = 1 + static_cast<size_t>(rng() % 4);
            std::string chunk(len, static_cast<char>('a' + ((round + actor) % 26)));
            peers[actor]->local_insert(pos, chunk);
        } else {
            const size_t pos = static_cast<size_t>(rng() % cur_len);
            const size_t len = 1 + static_cast<size_t>(rng() % std::min<size_t>(4, cur_len - pos));
            peers[actor]->local_delete(pos, len);
        }

        // Periodically sync pairs and run tombstone GC on the minimum state vector.
        if ((round % 5) == 0) {
            const size_t p1 = static_cast<size_t>(rng() % kPeers);
            const size_t p2 = (p1 + 1 + static_cast<size_t>(rng() % (kPeers - 1))) % kPeers;
            const auto d12 = crdt::codec::encode_delta(*peers[p1], peers[p2]->get_state_vector());
            const auto d21 = crdt::codec::encode_delta(*peers[p2], peers[p1]->get_state_vector());
            CHECK(tr, crdt::codec::apply_delta(*peers[p2], d12));
            CHECK(tr, crdt::codec::apply_delta(*peers[p1], d21));
        }

        if ((round % 25) == 0) {
            std::vector<StateVector> svs;
            svs.reserve(kPeers);
            for (const auto& p : peers) {
                svs.push_back(p->get_state_vector());
            }
            for (auto& p : peers) {
                const auto rep = p->gc_tombstones(svs);
                total_compacted += rep.compacted_chars;
                total_coalesced += rep.coalesced_blocks;
            }
        }
    }

    // Full star-topology sync after all rounds + GC.
    for (size_t i = 1; i < kPeers; ++i) {
        const auto d = crdt::codec::encode_delta(*peers[i], peers[0]->get_state_vector());
        CHECK(tr, crdt::codec::apply_delta(*peers[0], d));
    }
    for (size_t i = 1; i < kPeers; ++i) {
        const auto d = crdt::codec::encode_delta(*peers[0], peers[i]->get_state_vector());
        CHECK(tr, crdt::codec::apply_delta(*peers[i], d));
    }

    // Final GC pass across all peers.
    std::vector<StateVector> final_svs;
    final_svs.reserve(kPeers);
    for (const auto& p : peers) {
        final_svs.push_back(p->get_state_vector());
    }
    for (auto& p : peers) {
        const auto rep = p->gc_tombstones(final_svs);
        total_compacted += rep.compacted_chars;
        total_coalesced += rep.coalesced_blocks;
    }

    const std::string expected = peers[0]->get_text();
    for (size_t i = 1; i < kPeers; ++i) {
        CHECK(tr, peers[i]->get_text() == expected);
        CHECK(tr, peers[i]->get_state_vector().entries() == peers[0]->get_state_vector().entries());
    }
    CHECK(tr, total_compacted > 0);
    (void)total_coalesced;
}

}

void test_format_header_forward_compatibility(TestRunner& tr) { YataDoc src(42); src.local_insert(0, "hello"); auto snap = src.compact_snapshot(); CHECK(tr, snap.size() > 8 && snap[0] == 0x5AU && snap[1] == 0x53U && snap[2] == 2 && snap[3] == 2 && snap[6] == 8 && snap[7] == 0); YataDoc dst(43); CHECK(tr, dst.apply_compact_snapshot(snap)); CHECK(tr, dst.get_text() == "hello"); std::vector<uint8_t> legacy = {0x5AU, 0x53U, 0x01U}; legacy.insert(legacy.end(), snap.begin() + 8, snap.end()); YataDoc legacy_dst(44); CHECK(tr, legacy_dst.apply_compact_snapshot(legacy)); CHECK(tr, legacy_dst.get_text() == "hello"); auto future = snap; future[2] = 3; future[4] = 0x00; future[5] = 0x80; future[6] = 10; future.insert(future.begin() + 8, {0xAAU, 0xBBU}); YataDoc future_dst(45); CHECK(tr, future_dst.apply_compact_snapshot(future)); CHECK(tr, future_dst.get_text() == "hello"); auto unsupported = future; unsupported[3] = 3; YataDoc unsupported_dst(46); CHECK(tr, !unsupported_dst.apply_compact_snapshot(unsupported)); auto truncated = snap; truncated[6] = 0xFF; truncated[7] = 0xFF; YataDoc truncated_dst(47); CHECK(tr, !truncated_dst.apply_compact_snapshot(truncated)); auto delta = crdt::codec::encode_delta(src, StateVector{}); CHECK(tr, delta.size() > 8 && delta[0] == 0x5AU && delta[1] == 0x44U && delta[2] == 1 && delta[3] == 1); YataDoc delta_dst(48); CHECK(tr, crdt::codec::apply_delta(delta_dst, delta)); CHECK(tr, delta_dst.get_text() == "hello"); std::vector<uint8_t> legacy_delta(delta.begin() + 8, delta.end()); YataDoc legacy_delta_dst(49); CHECK(tr, crdt::codec::apply_delta(legacy_delta_dst, legacy_delta)); auto future_delta = delta; future_delta[2] = 2; future_delta[6] = 10; future_delta.insert(future_delta.begin() + 8, {0x01U, 0x02U}); YataDoc future_delta_dst(50); CHECK(tr, crdt::codec::apply_delta(future_delta_dst, future_delta)); auto unsupported_delta = delta; unsupported_delta[3] = 2; YataDoc unsupported_delta_dst(51); CHECK(tr, !crdt::codec::apply_delta(unsupported_delta_dst, unsupported_delta)); } int main() {
    auto start = std::chrono::steady_clock::now();
    TestRunner tr;

    tr.run("partial_insert_ranges", [&] { test_partial_insert_ranges(tr); });
    tr.run("concurrent_insert_at_index_0", [&] { test_concurrent_insert_at_index_0(tr); });
    tr.run("rle_split_and_tombstone", [&] { test_rle_split_and_tombstone(tr); });
    tr.run("binary_codec_roundtrip", [&] { test_binary_codec_roundtrip(tr); });
    tr.run("binary_codec_large_batches_and_malformed_counts", [&] { test_binary_codec_large_batches_and_malformed_counts(tr); });
    tr.run("pending_out_of_order_flush", [&] { test_pending_out_of_order_flush(tr); });
    tr.run("fuzz_convergence_5_peers_100k_ops", [&] { test_fuzz_convergence_5_peers_100k_ops(tr); });
    tr.run("evil_inputs_and_idempotency", [&] { test_evil_inputs_and_idempotency(tr); });
    tr.run("multi_peer_undo_redo_convergence", [&] { test_multi_peer_undo_redo_convergence(tr); });
    tr.run("zorv_map_and_list", [&] { test_zorv_map_and_list(tr); });
    tr.run("rich_text_marks", [&] { test_rich_text_marks(tr); });
    tr.run("mark_range_splitting", [&] { test_mark_range_splitting(tr); });
    tr.run("mark_concurrent_convergence", [&] { test_mark_concurrent_convergence(tr); });
    tr.run("compact_snapshot_pruning", [&] { test_compact_snapshot_pruning(tr); }); tr.run("format_header_forward_compatibility", [&] { test_format_header_forward_compatibility(tr); });
    tr.run("tombstone_compaction_frontier_gate", [&] { test_tombstone_compaction_frontier_gate(tr); });
    tr.run("tombstone_compaction_preserves_sec", [&] { test_tombstone_compaction_preserves_sec(tr); });
    tr.run("fuzz_tombstone_compaction_convergence", [&] { test_fuzz_tombstone_compaction_convergence(tr); });
    tr.run("fuzz_undo_and_list_convergence", [&] { test_fuzz_undo_and_list_convergence(tr); });
    tr.run("undo_redo_binary_merge_fuzz", [&] { test_undo_redo_binary_merge_fuzz(tr); });
    tr.run("zorv_list_50k_stress", [&] { test_zorv_list_50k_stress(tr); });
    tr.run("incremental_delta_compactness_and_roundtrip", [&] { test_incremental_delta_compactness_and_roundtrip(tr); });
    tr.run("incremental_delta_malformed_fuzz", [&] { test_incremental_delta_malformed_fuzz(tr); });
    tr.run("zorv_map_crdt_and_incremental_codec", [&] { test_zorv_map_crdt_and_incremental_codec(tr); });
    tr.run("fuzz_zorv_map_concurrent_convergence", [&] { test_fuzz_zorv_map_concurrent_convergence(tr); });
    tr.run("tombstone_gc_coalescing_and_reclaim", [&] { test_tombstone_gc_coalescing_and_reclaim(tr); });
    tr.run("fuzz_tombstone_gc_concurrent_resplits", [&] { test_fuzz_tombstone_gc_concurrent_resplits(tr); });

    auto end = std::chrono::steady_clock::now();
    auto ms = std::chrono::duration_cast<std::chrono::milliseconds>(end - start).count();

    std::cout << "Summary: " << tr.passed << " passed, " << tr.failed << " failed in " << ms << " ms\n";
    return tr.failed == 0 ? 0 : 1;
}
