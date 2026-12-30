import asyncio
import gc
import weakref

from zorv import (
    AsyncZorvDoc,
    MarkSet,
    SyncResult,
    ZorvDoc,
    ZorvList,
    ZorvMap,
    async_sync_docs,
    open_async_doc,
    open_doc,
    sync_docs,
)


def _assert_raises(exc_type: type[BaseException], fn, *args, **kwargs) -> None:
    try:
        fn(*args, **kwargs)
    except exc_type:
        return
    raise AssertionError(f"Expected {exc_type.__name__} to be raised")


async def _assert_raises_async(exc_type: type[BaseException], coro) -> None:
    try:
        await coro
    except exc_type:
        return
    raise AssertionError(f"Expected {exc_type.__name__} to be raised")


def test_sync_lifecycle_and_zero_leaks() -> None:
    # Context manager cleanup on normal exit
    with ZorvDoc(client_id=10) as doc:
        assert not doc.closed
        assert doc.client_id == 10
        doc.insert(0, "ctx")
        assert doc.get_text() == "ctx"
        assert str(doc) == "ctx"
        assert len(doc) == 3
        assert "open" in repr(doc)
    assert doc.closed and doc._handle == 0
    assert "closed" in repr(doc)

    # Double close is idempotent
    doc.close()
    assert doc.closed

    # Use-after-close raises RuntimeError instead of calling into C with handle 0
    _assert_raises(RuntimeError, doc.get_text)
    _assert_raises(RuntimeError, doc.insert, 0, "nope")
    _assert_raises(RuntimeError, doc.delete, 0, 1)
    _assert_raises(RuntimeError, doc.get_state_vector)
    _assert_raises(RuntimeError, doc.encode_delta)
    _assert_raises(RuntimeError, doc.apply_delta, b"x")
    _assert_raises(RuntimeError, doc.undo)
    _assert_raises(RuntimeError, doc.redo)

    # Context manager cleanup when an exception is raised inside the block
    leaked_ref: ZorvDoc | None = None
    try:
        with open_doc(client_id=101) as exc_doc:
            leaked_ref = exc_doc
            exc_doc.insert(0, "boom")
            raise ValueError("simulated failure")
    except ValueError:
        pass
    assert leaked_ref is not None and leaked_ref.closed and leaked_ref._handle == 0

    # Re-entering a closed doc fails cleanly
    _assert_raises(RuntimeError, leaked_ref.__enter__)

    # ZorvMap / ZorvList / MarkSet lifecycle, Pythonic dunders, and use-after-close
    with ZorvMap(11) as m, ZorvList(12) as lst, MarkSet(13) as marks:
        m["a"] = "1"
        assert "a" in m and "missing" not in m
        assert m["a"] == "1"
        _assert_raises(KeyError, lambda: m["missing"])
        del m["a"]
        assert "a" not in m
        _assert_raises(KeyError, m.__delitem__, "a")

        lst.insert(0, "x")
        lst.insert(1, "y")
        assert len(lst) == 2
        assert lst[0] == "x" and lst[-1] == "y"
        _assert_raises(IndexError, lambda: lst[5])

        assert isinstance(marks.encode(), bytes)
        with open_doc(client_id=14) as tmp_doc:
            tmp_doc.insert(0, "hello")
        _assert_raises(RuntimeError, marks.get_marks_at, tmp_doc, 0)
    assert m.closed and lst.closed and marks.closed
    assert m._handle == 0 and lst._handle == 0 and marks._handle == 0
    _assert_raises(RuntimeError, m.get, "a")
    _assert_raises(RuntimeError, lst.size)
    _assert_raises(RuntimeError, marks.encode)

    # GC / weakref.finalize cleanup without explicit close()
    unclosed = ZorvDoc(client_id=200)
    unclosed.insert(0, "gc-test")
    finalizer = unclosed._finalizer
    ref = weakref.ref(unclosed)
    assert finalizer.alive
    del unclosed
    gc.collect()
    assert ref() is None
    assert not finalizer.alive, "C++ doc_destroy finalizer did not run on GC"

    # Stress create/destroy loop to verify zero handle/memory leak under churn
    for i in range(500):
        with ZorvDoc(client_id=1000 + i) as d:
            d.insert(0, f"payload-{i}")
            assert d.get_text() == f"payload-{i}"
        assert d.closed and not d._finalizer.alive


def test_inspect_state_vector() -> None:
    with open_doc(300) as a, open_doc(42) as b:
        assert a.inspect_state_vector() == {}
        # Both client ID 300 and the zero-based clock 129 span multiple bytes.
        a.insert(0, "x" * 130)
        assert a.inspect_state_vector() == {300: 129}
        b.insert(0, "y")
        a.sync_with(b)

        encoded = a.get_state_vector()
        clocks = a.inspect_state_vector()
        assert clocks == b.inspect_state_vector() == {300: 129, 42: 0}
        clocks.clear()
        assert a.get_state_vector() == encoded
        assert a.inspect_state_vector() == {300: 129, 42: 0}

    _assert_raises(RuntimeError, a.inspect_state_vector)


def test_state_vector_sync_helpers() -> None:
    with open_doc(1) as a, open_doc(2) as b, open_doc(3) as c:
        a.insert(0, "hello")
        b.insert(0, "world ")
        c.insert(0, "🚀 ")

        # Unidirectional pull_from and push_to
        pulled = b.pull_from(a)
        assert pulled > 0
        assert "hello" in b.get_text() and "world " in b.get_text()

        # Already up-to-date pull is a no-op
        assert b.pull_from(a) == 0

        # Bidirectional sync_with
        res = a.sync_with(b)
        assert isinstance(res, SyncResult)
        received, sent = res
        assert received > 0 and sent == 0
        assert a.get_text() == b.get_text()

        # Self-sync is a safe no-op
        assert a.sync_with(a) == SyncResult(0, 0)

        # Multi-peer sync_docs convergence across 3 peers with UTF-8/emoji
        applied = sync_docs(a, b, c)
        assert applied > 0
        assert a.get_text() == b.get_text() == c.get_text()
        assert "🚀 " in a.get_text() and "hello" in a.get_text() and "world " in a.get_text()

        # Second pass after convergence applies 0 ops
        assert sync_docs(a, b, c) == 0

        # Subsequent concurrent edits + delete converge cleanly
        a.insert(len(a), "!")
        c.delete(0, 2)
        assert sync_docs(a, b, c) > 0
        assert a.get_text() == b.get_text() == c.get_text()


async def test_async_and_context_managers() -> None:
    async with AsyncZorvDoc(client_id=20) as a1, AsyncZorvDoc(client_id=21) as a2:
        assert not a1.closed and a1.client_id == 20
        d = await a1.insert(0, "async")
        await a2.apply_delta(d)
        assert await a1.get_text() == await a2.get_text() == "async"
        assert await a1.inspect_state_vector() == await a2.inspect_state_vector() == {20: 4}

        # Concurrent async edits on the same doc are serialized safely by asyncio.Lock
        await asyncio.gather(
            a1.insert(5, " A"),
            a1.insert(5, " B"),
            a2.insert(0, "[peer2] "),
        )
        res = await a1.sync_with(a2)
        assert res.received_ops > 0 and res.sent_ops > 0
        assert await a1.get_text() == await a2.get_text()
        assert await a1.sync_with(a2) == SyncResult(0, 0)
    assert a1.closed and a2.closed
    assert a1._doc._handle == 0 and a2._doc._handle == 0
    await _assert_raises_async(RuntimeError, a1.get_text())
    await _assert_raises_async(RuntimeError, a1.inspect_state_vector())

    # Async multi-peer sync + open_async_doc exception cleanup
    async with open_async_doc(30) as p1, open_async_doc(31) as p2, open_async_doc(32) as p3:
        await asyncio.gather(
            p1.insert(0, "alpha "),
            p2.insert(0, "beta "),
            p3.insert(0, "gamma"),
        )
        total = await async_sync_docs(p1, p2, p3)
        assert total > 0
        t1, t2, t3 = await asyncio.gather(p1.get_text(), p2.get_text(), p3.get_text())
        assert t1 == t2 == t3
        assert await async_sync_docs(p1, p2, p3) == 0
    assert p1.closed and p2.closed and p3.closed

    # Exception inside open_async_doc still closes native handle
    leaked_async: AsyncZorvDoc | None = None
    try:
        async with open_async_doc(33) as exc_async:
            leaked_async = exc_async
            await exc_async.insert(0, "fail")
            raise RuntimeError("async boom")
    except RuntimeError:
        pass
    assert leaked_async is not None and leaked_async.closed

    # AsyncZorvSession: async with lifecycle, queued non-blocking delta application, metadata, sync
    from zorv import AsyncZorvSession, SessionStats, open_async_session

    async with (
        AsyncZorvSession(client_id=40, room_id="room-alpha", initial_text="hello") as s1,
        open_async_session(client_id=41, room_id="room-alpha") as s2,
    ):
        assert s1.room_id == "room-alpha"
        assert await s1.get_text() == "hello"
        base_delta = await s1.encode_delta()
        d_edit = await s1.insert(5, " session")

        await s2.enqueue_delta(base_delta)
        await s2.enqueue_delta(d_edit)
        pending_stats = await s2.stats()
        assert isinstance(pending_stats, SessionStats)
        assert pending_stats.pending_deltas == 2

        applied = await s2.flush()
        assert applied > 0
        assert await s2.get_text() == "hello session"
        after_stats = await s2.stats()
        assert after_stats.pending_deltas == 0
        assert after_stats.applied_deltas == 2
        assert after_stats.text_length == len("hello session")

        # Batch apply_deltas + bidirectional sync_with
        d_more = await s2.insert(0, "[s2] ")
        assert await s1.apply_deltas([d_more]) > 0
        await s1.insert(0, "[s1] ")
        sync_res = await s1.sync_with(s2)
        assert sync_res.sent_ops > 0
        assert await s1.get_text() == await s2.get_text()

        # Session metadata CRDT sync
        await s1.set_meta("cursor", "12")
        assert await s1.get_meta("cursor") == "12"
        assert await s2.apply_meta_delta(await s1.encode_meta_delta())
        assert await s2.get_meta("cursor") == "12"
        await s1.delete_meta("cursor")
        assert await s1.get_meta("cursor") is None

    assert s1.closed and s2.closed
    await _assert_raises_async(RuntimeError, s1.get_text())
    await _assert_raises_async(RuntimeError, s2.flush())

    # Exception inside AsyncZorvSession still cleans up both doc and meta handles
    leaked_session: AsyncZorvSession | None = None
    try:
        async with open_async_session(client_id=42, room_id="room-err") as err_s:
            leaked_session = err_s
            await err_s.insert(0, "boom")
            raise ValueError("session fail")
    except ValueError:
        pass
    assert leaked_session is not None and leaked_session.closed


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

    test_sync_lifecycle_and_zero_leaks()
    test_inspect_state_vector()
    test_state_vector_sync_helpers()
    asyncio.run(test_async_and_context_managers())
    print("Python zorv-py convergence and lifecycle tests PASSED")


if __name__ == "__main__":
    main()
