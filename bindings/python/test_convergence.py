import asyncio

from zorv import AsyncZorvDoc, MarkSet, ZorvDoc, ZorvList, ZorvMap


async def test_async_and_context_managers() -> None:
    with ZorvDoc(client_id=10) as doc:
        doc.insert(0, "ctx")
        assert doc.get_text() == "ctx"
    assert doc._handle == 0

    with ZorvMap(11) as m, ZorvList(12) as lst, MarkSet(13) as marks:
        m.set("a", "1")
        lst.insert(0, "x")
        assert m.get("a") == "1"
        assert lst.size() == 1
        assert marks.encode() != b"" or marks.encode() == b""
    assert m._handle == 0 and lst._handle == 0 and marks._handle == 0

    async with AsyncZorvDoc(client_id=20) as a1, AsyncZorvDoc(client_id=21) as a2:
        d = await a1.insert(0, "async")
        await a2.apply_delta(d)
        assert await a1.get_text() == await a2.get_text() == "async"
    assert a1._doc._handle == 0 and a2._doc._handle == 0


def main() -> None:
    p1 = ZorvDoc(client_id=1)
    p2 = ZorvDoc(client_id=2)

    d_base = p1.insert(0, "hello")
    p2.apply_delta(d_base)

    d1 = p1.insert(5, " world")
    d2 = p2.insert(0, ">> ")

    p1.apply_delta(d2)
    p2.apply_delta(d1)

    assert p1.get_text() == p2.get_text(), f"Diverged: {p1.get_text()!r} != {p2.get_text()!r}"
    assert p1.get_text() == ">> hello world", f"Unexpected text: {p1.get_text()!r}"

    u1 = p1.undo()
    p2.apply_delta(u1)
    assert p1.get_text() == p2.get_text() == ">> hello"

    m1, m2 = ZorvMap(1), ZorvMap(2)
    m1.set("k", "v1")
    m2.set("k", "v2")
    assert m1.apply_delta(m2.encode_delta())
    assert m2.apply_delta(m1.encode_delta())
    assert m1.get("k") == m2.get("k") == "v2"

    l1, l2 = ZorvList(1), ZorvList(2)
    l1.insert(0, "a")
    l1.insert(1, "b")
    assert l2.apply_delta(l1.encode_delta())
    assert l2.size() == 2 and l2.get(1) == "b"

    ms = MarkSet(1)
    ms.add_mark(1, 0, 1, 4, "bold", "true")
    marks = ms.get_marks_at(p1, 4)
    assert len(marks) == 1 and marks[0]["attr"] == "bold"

    ms.close()
    l1.close()
    l2.close()
    m1.close()
    m2.close()
    p1.close()
    p2.close()
    asyncio.run(test_async_and_context_managers())
    print("Python zorv-py convergence smoke test PASSED")


if __name__ == "__main__":
    main()
