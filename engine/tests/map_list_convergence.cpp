#include "zorv_list.hpp"
#include "zorv_map.hpp"

#include <iostream>
#include <stdexcept>
#include <string>
#include <vector>

namespace {

void check(bool condition, const char* message) {
    if (!condition) {
        throw std::runtime_error(message);
    }
}

void concurrent_overwrites() {
    crdt::ZorvMap a(1), b(2);
    b.integrate(a.set("title", "draft"));
    const auto left = a.set("title", "first");
    const auto right = b.set("title", "second");
    a.integrate(right);
    b.integrate(left);
    check(a.get("title") == "second" && b.get("title") == "second",
          "higher client ID should break a timestamp tie");

    b.integrate(a.set("title", "final"));
    a.integrate(right);
    check(a.get("title") == "final" && b.get("title") == "final",
          "a later write should beat the higher client ID");
}

void concurrent_erase_and_write() {
    crdt::ZorvMap a(1), b(2);
    b.integrate(a.set("title", "draft"));
    const auto edit = a.set("title", "edited");
    const auto removal = b.erase("title");
    a.integrate(removal);
    b.integrate(edit);
    check(!a.has("title") && !b.has("title"), "late edit resurrected a deleted key");
    check(a.all_entries() == b.all_entries(), "replicas retained different tombstones");

    b.integrate(a.set("title", "restored"));
    a.integrate(removal);
    check(a.get("title") == "restored" && b.get("title") == "restored",
          "replaying the old erase removed the restored value");
}

void same_index_edits() {
    crdt::ZorvList a(1), b(2);
    b.integrate(a.insert(0, "start"));
    b.integrate(a.insert(1, "end"));
    const auto left = a.insert(1, "A");
    const auto right = b.insert(1, "B");
    a.integrate(right);
    b.integrate(left);
    const std::vector<std::string> inserted{"start", "A", "B", "end"};
    check(a.items() == inserted && b.items() == inserted, "unexpected concurrent insert order");

    const auto first = a.erase(1);
    const auto second = b.erase(1);
    check(first && second && first->id == second->id, "deletes targeted different items");
    a.integrate(*second);
    b.integrate(*first);
    const std::vector<std::string> remaining{"start", "B", "end"};
    check(a.items() == remaining && b.items() == remaining, "duplicate delete removed a neighbor");
    check(a.size() == remaining.size() && b.size() == remaining.size(), "delete counted twice");
}

} // namespace

int main() {
    try {
        concurrent_overwrites();
        concurrent_erase_and_write();
        same_index_edits();
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
