from __future__ import annotations

import asyncio
import ctypes
import os
import weakref
from collections.abc import AsyncIterator, Iterable, Iterator
from contextlib import asynccontextmanager, contextmanager
from pathlib import Path
from types import TracebackType
from typing import NamedTuple, Optional, TypedDict

__all__ = [
    "AsyncZorvDoc",
    "AsyncZorvSession",
    "MarkEntry",
    "MarkSet",
    "SessionStats",
    "SyncResult",
    "ZorvDoc",
    "ZorvLib",
    "ZorvList",
    "ZorvMap",
    "async_sync_docs",
    "open_async_doc",
    "open_async_session",
    "open_doc",
    "sync_docs",
]


class MarkEntry(TypedDict):
    start: int
    end: int
    attr: str
    value: str


class SyncResult(NamedTuple):
    """Number of operations applied during a bidirectional state-vector sync."""

    received_ops: int
    sent_ops: int


class SessionStats(NamedTuple):
    """Point-in-time counters for an `AsyncZorvSession`."""

    applied_deltas: int
    applied_ops: int
    pending_deltas: int
    text_length: int


def _default_lib_path() -> Path:
    env_path = os.environ.get("ZORV_LIB_PATH")
    if env_path:
        return Path(env_path)
    return Path(__file__).resolve().parent.parent / "lib" / "libzorv.so"


class ZorvLib:
    def __init__(self, lib_path: Optional[Path] = None) -> None:
        path = lib_path or _default_lib_path()
        self._lib = ctypes.CDLL(str(path))

        self._lib.doc_create.argtypes = [ctypes.c_uint64]
        self._lib.doc_create.restype = ctypes.c_uint32

        self._lib.doc_destroy.argtypes = [ctypes.c_uint32]
        self._lib.doc_destroy.restype = None

        self._lib.doc_local_insert.argtypes = [ctypes.c_uint32, ctypes.c_size_t, ctypes.c_char_p, ctypes.c_size_t]
        self._lib.doc_local_insert.restype = ctypes.c_size_t

        self._lib.doc_local_delete.argtypes = [ctypes.c_uint32, ctypes.c_size_t, ctypes.c_size_t]
        self._lib.doc_local_delete.restype = ctypes.c_size_t

        self._lib.doc_get_state_vector.argtypes = [ctypes.c_uint32]
        self._lib.doc_get_state_vector.restype = ctypes.c_size_t

        self._lib.doc_encode_delta.argtypes = [ctypes.c_uint32, ctypes.c_void_p, ctypes.c_size_t]
        self._lib.doc_encode_delta.restype = ctypes.c_size_t

        self._lib.doc_apply_delta.argtypes = [ctypes.c_uint32, ctypes.c_void_p, ctypes.c_size_t]
        self._lib.doc_apply_delta.restype = ctypes.c_uint32

        self._lib.doc_get_out_ptr.argtypes = [ctypes.c_uint32]
        self._lib.doc_get_out_ptr.restype = ctypes.c_void_p

        self._lib.doc_get_text.argtypes = [ctypes.c_uint32]
        self._lib.doc_get_text.restype = ctypes.c_size_t

        self._lib.doc_get_text_ptr.argtypes = [ctypes.c_uint32]
        self._lib.doc_get_text_ptr.restype = ctypes.c_void_p

        self._lib.doc_undo.argtypes = [ctypes.c_uint32]
        self._lib.doc_undo.restype = ctypes.c_size_t

        self._lib.doc_redo.argtypes = [ctypes.c_uint32]
        self._lib.doc_redo.restype = ctypes.c_size_t

        self._lib.map_create.argtypes = [ctypes.c_uint64]
        self._lib.map_create.restype = ctypes.c_uint32
        self._lib.map_destroy.argtypes = [ctypes.c_uint32]
        self._lib.map_destroy.restype = None
        self._lib.map_set.argtypes = [ctypes.c_uint32, ctypes.c_char_p, ctypes.c_size_t, ctypes.c_char_p, ctypes.c_size_t]
        self._lib.map_set.restype = None
        self._lib.map_has.argtypes = [ctypes.c_uint32, ctypes.c_char_p, ctypes.c_size_t]
        self._lib.map_has.restype = ctypes.c_uint32
        self._lib.map_get.argtypes = [ctypes.c_uint32, ctypes.c_char_p, ctypes.c_size_t]
        self._lib.map_get.restype = ctypes.c_size_t
        self._lib.map_delete.argtypes = [ctypes.c_uint32, ctypes.c_char_p, ctypes.c_size_t]
        self._lib.map_delete.restype = None
        self._lib.map_encode_delta.argtypes = [ctypes.c_uint32]
        self._lib.map_encode_delta.restype = ctypes.c_size_t
        self._lib.map_apply_delta.argtypes = [ctypes.c_uint32, ctypes.c_void_p, ctypes.c_size_t]
        self._lib.map_apply_delta.restype = ctypes.c_uint32
        self._lib.map_get_out_ptr.argtypes = [ctypes.c_uint32]
        self._lib.map_get_out_ptr.restype = ctypes.c_void_p

        self._lib.list_create.argtypes = [ctypes.c_uint64]
        self._lib.list_create.restype = ctypes.c_uint32
        self._lib.list_destroy.argtypes = [ctypes.c_uint32]
        self._lib.list_destroy.restype = None
        self._lib.list_insert.argtypes = [ctypes.c_uint32, ctypes.c_size_t, ctypes.c_char_p, ctypes.c_size_t]
        self._lib.list_insert.restype = None
        self._lib.list_delete.argtypes = [ctypes.c_uint32, ctypes.c_size_t]
        self._lib.list_delete.restype = ctypes.c_uint32
        self._lib.list_size.argtypes = [ctypes.c_uint32]
        self._lib.list_size.restype = ctypes.c_size_t
        self._lib.list_get.argtypes = [ctypes.c_uint32, ctypes.c_size_t]
        self._lib.list_get.restype = ctypes.c_size_t
        self._lib.list_encode_delta.argtypes = [ctypes.c_uint32]
        self._lib.list_encode_delta.restype = ctypes.c_size_t
        self._lib.list_apply_delta.argtypes = [ctypes.c_uint32, ctypes.c_void_p, ctypes.c_size_t]
        self._lib.list_apply_delta.restype = ctypes.c_uint32
        self._lib.list_get_out_ptr.argtypes = [ctypes.c_uint32]
        self._lib.list_get_out_ptr.restype = ctypes.c_void_p

        self._lib.marks_create.argtypes = [ctypes.c_uint64]
        self._lib.marks_create.restype = ctypes.c_uint32
        self._lib.marks_destroy.argtypes = [ctypes.c_uint32]
        self._lib.marks_destroy.restype = None
        self._lib.marks_add_mark.argtypes = [
            ctypes.c_uint32,
            ctypes.c_uint64,
            ctypes.c_uint32,
            ctypes.c_uint64,
            ctypes.c_uint32,
            ctypes.c_char_p,
            ctypes.c_size_t,
            ctypes.c_char_p,
            ctypes.c_size_t,
        ]
        self._lib.marks_add_mark.restype = None
        self._lib.marks_remove_mark.argtypes = [
            ctypes.c_uint32,
            ctypes.c_uint64,
            ctypes.c_uint32,
            ctypes.c_uint64,
            ctypes.c_uint32,
            ctypes.c_char_p,
            ctypes.c_size_t,
        ]
        self._lib.marks_remove_mark.restype = None
        self._lib.marks_get_marks_at.argtypes = [ctypes.c_uint32, ctypes.c_uint32, ctypes.c_size_t]
        self._lib.marks_get_marks_at.restype = ctypes.c_size_t
        self._lib.marks_encode.argtypes = [ctypes.c_uint32]
        self._lib.marks_encode.restype = ctypes.c_size_t
        self._lib.marks_decode.argtypes = [ctypes.c_uint32, ctypes.c_void_p, ctypes.c_size_t]
        self._lib.marks_decode.restype = ctypes.c_uint32
        self._lib.marks_get_out_ptr.argtypes = [ctypes.c_uint32]
        self._lib.marks_get_out_ptr.restype = ctypes.c_void_p


_shared_lib: Optional[ZorvLib] = None


def _get_lib() -> ZorvLib:
    global _shared_lib
    if _shared_lib is None:
        _shared_lib = ZorvLib()
    return _shared_lib


def _read_varint(buf: bytes, pos: int) -> tuple[int, int]:
    """Read an unsigned 64-bit varint and return the value and next offset."""
    value = 0
    for shift in range(0, 64, 7):
        if pos >= len(buf):
            raise ValueError("Truncated varint")
        byte = buf[pos]
        pos += 1
        if shift == 63 and byte > 1:
            raise ValueError("Varint overflow")
        value |= (byte & 0x7F) << shift
        if byte < 0x80:
            return value, pos
    raise ValueError("Varint exceeds max length")


class ZorvDoc:
    def __init__(self, client_id: int = 1) -> None:
        self._handle = 0
        self._client_id = client_id
        self._lib = _get_lib()._lib
        handle = self._lib.doc_create(client_id)
        if handle == 0:
            raise RuntimeError("Failed to create ZorvDoc")
        self._handle = handle
        self._finalizer = weakref.finalize(self, self._lib.doc_destroy, handle)

    @property
    def client_id(self) -> int:
        return self._client_id

    @property
    def closed(self) -> bool:
        return self._handle == 0

    def _require_open(self) -> int:
        if self._handle == 0:
            raise RuntimeError("ZorvDoc is closed")
        return self._handle

    def _read_out(self, handle: int, length: int) -> bytes:
        if length == 0:
            return b""
        ptr = self._lib.doc_get_out_ptr(handle)
        if not ptr:
            return b""
        return ctypes.string_at(ptr, length)

    def _codepoint_to_utf8_offset(self, index: int) -> int:
        if index <= 0:
            return 0
        return len(self.get_text()[:index].encode("utf-8"))

    def insert(self, index: int, text: str) -> bytes:
        handle = self._require_open()
        raw = text.encode("utf-8")
        if not raw:
            return b""
        byte_index = self._codepoint_to_utf8_offset(index)
        n = self._lib.doc_local_insert(handle, byte_index, raw, len(raw))
        return self._read_out(handle, n)

    def delete(self, index: int, length: int) -> bytes:
        handle = self._require_open()
        if length <= 0:
            return b""
        start = max(0, index)
        end = index + length
        if end <= start:
            return b""
        current = self.get_text()
        byte_start = len(current[:start].encode("utf-8"))
        byte_end = len(current[:end].encode("utf-8"))
        byte_len = byte_end - byte_start
        if byte_len <= 0:
            return b""
        n = self._lib.doc_local_delete(handle, byte_start, byte_len)
        return self._read_out(handle, n)

    def get_text(self) -> str:
        handle = self._require_open()
        n = self._lib.doc_get_text(handle)
        if n == 0:
            return ""
        ptr = self._lib.doc_get_text_ptr(handle)
        if not ptr:
            return ""
        return ctypes.string_at(ptr, n).decode("utf-8")

    def get_state_vector(self) -> bytes:
        handle = self._require_open()
        n = self._lib.doc_get_state_vector(handle)
        return self._read_out(handle, n)

    def inspect_state_vector(self) -> dict[int, int]:
        """Return a snapshot mapping each client ID to its last known zero-based clock."""
        data = self.get_state_vector()
        count, pos = _read_varint(data, 0)
        clocks: dict[int, int] = {}
        for _ in range(count):
            client_id, pos = _read_varint(data, pos)
            clock, pos = _read_varint(data, pos)
            if clock > 0xFFFFFFFF:
                raise ValueError("State vector clock overflow")
            clocks[client_id] = clock
        if pos != len(data):
            raise ValueError("Trailing bytes in state vector")
        return clocks

    def encode_delta(self, remote_sv: bytes = b"") -> bytes:
        handle = self._require_open()
        if not remote_sv:
            n = self._lib.doc_encode_delta(handle, None, 0)
            return self._read_out(handle, n)
        buf = ctypes.create_string_buffer(remote_sv, len(remote_sv))
        n = self._lib.doc_encode_delta(handle, ctypes.cast(buf, ctypes.c_void_p), len(remote_sv))
        return self._read_out(handle, n)

    def apply_delta(self, delta: bytes) -> int:
        handle = self._require_open()
        if not delta:
            return 0
        buf = ctypes.create_string_buffer(delta, len(delta))
        return int(self._lib.doc_apply_delta(handle, ctypes.cast(buf, ctypes.c_void_p), len(delta)))

    def pull_from(self, other: ZorvDoc) -> int:
        """Pull operations from `other` that are missing from `self` via state vectors."""
        self._require_open()
        other._require_open()
        if self is other:
            return 0
        local_sv = self.get_state_vector()
        delta = other.encode_delta(local_sv)
        return self.apply_delta(delta)

    def push_to(self, other: ZorvDoc) -> int:
        """Push operations from `self` that are missing from `other` via state vectors."""
        return other.pull_from(self)

    def sync_with(self, other: ZorvDoc) -> SyncResult:
        """Perform a bidirectional state-vector sync between `self` and `other`."""
        self._require_open()
        other._require_open()
        if self is other:
            return SyncResult(0, 0)
        local_sv = self.get_state_vector()
        remote_sv = other.get_state_vector()
        delta_for_self = other.encode_delta(local_sv)
        delta_for_other = self.encode_delta(remote_sv)
        received = self.apply_delta(delta_for_self)
        sent = other.apply_delta(delta_for_other)
        return SyncResult(received_ops=received, sent_ops=sent)

    def undo(self) -> bytes:
        handle = self._require_open()
        n = self._lib.doc_undo(handle)
        return self._read_out(handle, n)

    def redo(self) -> bytes:
        handle = self._require_open()
        n = self._lib.doc_redo(handle)
        return self._read_out(handle, n)

    def close(self) -> None:
        handle = getattr(self, "_handle", 0)
        if handle != 0:
            self._handle = 0
            finalizer = getattr(self, "_finalizer", None)
            if finalizer is not None and finalizer.alive:
                finalizer()
            else:
                self._lib.doc_destroy(handle)

    def __len__(self) -> int:
        return len(self.get_text())

    def __str__(self) -> str:
        return self.get_text()

    def __repr__(self) -> str:
        state = "closed" if self.closed else "open"
        return f"ZorvDoc(client_id={self._client_id}, state={state})"

    def __enter__(self) -> ZorvDoc:
        self._require_open()
        return self

    def __exit__(
        self,
        exc_type: Optional[type[BaseException]],
        exc_val: Optional[BaseException],
        exc_tb: Optional[TracebackType],
    ) -> None:
        self.close()

    def __del__(self) -> None:
        self.close()


class AsyncZorvDoc:
    def __init__(self, client_id: int = 1) -> None:
        self._doc = ZorvDoc(client_id=client_id)
        self._lock = asyncio.Lock()

    @property
    def client_id(self) -> int:
        return self._doc.client_id

    @property
    def closed(self) -> bool:
        return self._doc.closed

    async def insert(self, index: int, text: str) -> bytes:
        async with self._lock:
            return await asyncio.to_thread(self._doc.insert, index, text)

    async def delete(self, index: int, length: int) -> bytes:
        async with self._lock:
            return await asyncio.to_thread(self._doc.delete, index, length)

    async def get_text(self) -> str:
        async with self._lock:
            return await asyncio.to_thread(self._doc.get_text)

    async def get_state_vector(self) -> bytes:
        async with self._lock:
            return await asyncio.to_thread(self._doc.get_state_vector)

    async def inspect_state_vector(self) -> dict[int, int]:
        """Return a snapshot mapping each client ID to its last known zero-based clock."""
        async with self._lock:
            return await asyncio.to_thread(self._doc.inspect_state_vector)

    async def encode_delta(self, remote_sv: bytes = b"") -> bytes:
        async with self._lock:
            return await asyncio.to_thread(self._doc.encode_delta, remote_sv)

    async def apply_delta(self, delta: bytes) -> int:
        async with self._lock:
            return await asyncio.to_thread(self._doc.apply_delta, delta)

    async def pull_from(self, other: AsyncZorvDoc) -> int:
        """Pull operations from `other` that are missing from `self` via state vectors."""
        if self is other:
            if self.closed:
                raise RuntimeError("ZorvDoc is closed")
            return 0
        local_sv = await self.get_state_vector()
        delta = await other.encode_delta(local_sv)
        return await self.apply_delta(delta)

    async def push_to(self, other: AsyncZorvDoc) -> int:
        """Push operations from `self` that are missing from `other` via state vectors."""
        return await other.pull_from(self)

    async def sync_with(self, other: AsyncZorvDoc) -> SyncResult:
        """Perform a bidirectional state-vector sync between `self` and `other`."""
        if self is other:
            if self.closed:
                raise RuntimeError("ZorvDoc is closed")
            return SyncResult(0, 0)
        local_sv, remote_sv = await asyncio.gather(self.get_state_vector(), other.get_state_vector())
        delta_for_self, delta_for_other = await asyncio.gather(
            other.encode_delta(local_sv),
            self.encode_delta(remote_sv),
        )
        received, sent = await asyncio.gather(
            self.apply_delta(delta_for_self),
            other.apply_delta(delta_for_other),
        )
        return SyncResult(received_ops=received, sent_ops=sent)

    async def undo(self) -> bytes:
        async with self._lock:
            return await asyncio.to_thread(self._doc.undo)

    async def redo(self) -> bytes:
        async with self._lock:
            return await asyncio.to_thread(self._doc.redo)

    async def close(self) -> None:
        async with self._lock:
            await asyncio.to_thread(self._doc.close)

    def __repr__(self) -> str:
        state = "closed" if self.closed else "open"
        return f"AsyncZorvDoc(client_id={self.client_id}, state={state})"

    async def __aenter__(self) -> AsyncZorvDoc:
        if self.closed:
            raise RuntimeError("ZorvDoc is closed")
        return self

    async def __aexit__(
        self,
        exc_type: Optional[type[BaseException]],
        exc_val: Optional[BaseException],
        exc_tb: Optional[TracebackType],
    ) -> None:
        await self.close()


@contextmanager
def open_doc(client_id: int = 1) -> Iterator[ZorvDoc]:
    """Context manager that creates a `ZorvDoc` and guarantees C memory cleanup on exit."""
    doc = ZorvDoc(client_id=client_id)
    try:
        yield doc
    finally:
        doc.close()


@asynccontextmanager
async def open_async_doc(client_id: int = 1) -> AsyncIterator[AsyncZorvDoc]:
    """Async context manager that creates an `AsyncZorvDoc` and guarantees C memory cleanup on exit."""
    doc = AsyncZorvDoc(client_id=client_id)
    try:
        yield doc
    finally:
        await doc.close()


def sync_docs(*docs: ZorvDoc) -> int:
    """Synchronize two or more `ZorvDoc` peers via state-vector deltas until all converge.

    Uses a two-pass star topology through `docs[0]` so N peers converge in O(N) delta exchanges.
    Returns the total number of operations applied across all peers.
    """
    if len(docs) < 2:
        for d in docs:
            d._require_open()
        return 0
    hub = docs[0]
    total = 0
    for peer in docs[1:]:
        total += hub.pull_from(peer)
    for peer in docs[1:]:
        total += peer.pull_from(hub)
    return total


async def async_sync_docs(*docs: AsyncZorvDoc) -> int:
    """Asynchronously synchronize two or more `AsyncZorvDoc` peers via state-vector deltas.

    Uses a two-pass star topology through `docs[0]` so N peers converge in O(N) delta exchanges.
    Returns the total number of operations applied across all peers.
    """
    if len(docs) < 2:
        for d in docs:
            if d.closed:
                raise RuntimeError("ZorvDoc is closed")
        return 0
    hub = docs[0]
    total = 0
    for peer in docs[1:]:
        total += await hub.pull_from(peer)
    results = await asyncio.gather(*(peer.pull_from(hub) for peer in docs[1:]))
    return total + sum(results)


class ZorvMap:
    def __init__(self, client_id: int = 1) -> None:
        self._handle = 0
        self._client_id = client_id
        self._lib = _get_lib()._lib
        handle = self._lib.map_create(client_id)
        if handle == 0:
            raise RuntimeError("Failed to create ZorvMap")
        self._handle = handle
        self._finalizer = weakref.finalize(self, self._lib.map_destroy, handle)

    @property
    def closed(self) -> bool:
        return self._handle == 0

    def _require_open(self) -> int:
        if self._handle == 0:
            raise RuntimeError("ZorvMap is closed")
        return self._handle

    def set(self, key: str, value: str) -> None:
        handle = self._require_open()
        kb, vb = key.encode("utf-8"), value.encode("utf-8")
        self._lib.map_set(handle, kb, len(kb), vb, len(vb))

    def has(self, key: str) -> bool:
        handle = self._require_open()
        kb = key.encode("utf-8")
        return bool(self._lib.map_has(handle, kb, len(kb)) != 0)

    def get(self, key: str) -> Optional[str]:
        handle = self._require_open()
        kb = key.encode("utf-8")
        if self._lib.map_has(handle, kb, len(kb)) == 0:
            return None
        n = self._lib.map_get(handle, kb, len(kb))
        if n == 0:
            return ""
        ptr = self._lib.map_get_out_ptr(handle)
        if not ptr:
            return ""
        return ctypes.string_at(ptr, n).decode("utf-8")

    def delete(self, key: str) -> None:
        handle = self._require_open()
        kb = key.encode("utf-8")
        self._lib.map_delete(handle, kb, len(kb))

    def encode_delta(self) -> bytes:
        handle = self._require_open()
        n = self._lib.map_encode_delta(handle)
        if n == 0:
            return b""
        ptr = self._lib.map_get_out_ptr(handle)
        if not ptr:
            return b""
        return ctypes.string_at(ptr, n)

    def apply_delta(self, delta: bytes) -> bool:
        handle = self._require_open()
        if not delta:
            return False
        buf = ctypes.create_string_buffer(delta, len(delta))
        return bool(self._lib.map_apply_delta(handle, ctypes.cast(buf, ctypes.c_void_p), len(delta)) != 0)

    def close(self) -> None:
        handle = getattr(self, "_handle", 0)
        if handle != 0:
            self._handle = 0
            finalizer = getattr(self, "_finalizer", None)
            if finalizer is not None and finalizer.alive:
                finalizer()
            else:
                self._lib.map_destroy(handle)

    def __contains__(self, key: object) -> bool:
        if not isinstance(key, str):
            return False
        return self.has(key)

    def __getitem__(self, key: str) -> str:
        val = self.get(key)
        if val is None:
            raise KeyError(key)
        return val

    def __setitem__(self, key: str, value: str) -> None:
        self.set(key, value)

    def __delitem__(self, key: str) -> None:
        if not self.has(key):
            raise KeyError(key)
        self.delete(key)

    def __repr__(self) -> str:
        state = "closed" if self.closed else "open"
        return f"ZorvMap(client_id={self._client_id}, state={state})"

    def __enter__(self) -> ZorvMap:
        self._require_open()
        return self

    def __exit__(
        self,
        exc_type: Optional[type[BaseException]],
        exc_val: Optional[BaseException],
        exc_tb: Optional[TracebackType],
    ) -> None:
        self.close()

    def __del__(self) -> None:
        self.close()


class ZorvList:
    def __init__(self, client_id: int = 1) -> None:
        self._handle = 0
        self._client_id = client_id
        self._lib = _get_lib()._lib
        handle = self._lib.list_create(client_id)
        if handle == 0:
            raise RuntimeError("Failed to create ZorvList")
        self._handle = handle
        self._finalizer = weakref.finalize(self, self._lib.list_destroy, handle)

    @property
    def closed(self) -> bool:
        return self._handle == 0

    def _require_open(self) -> int:
        if self._handle == 0:
            raise RuntimeError("ZorvList is closed")
        return self._handle

    def insert(self, index: int, value: str) -> None:
        handle = self._require_open()
        if index < 0:
            raise ValueError("index must be non-negative")
        vb = value.encode("utf-8")
        self._lib.list_insert(handle, index, vb, len(vb))

    def delete(self, index: int) -> bool:
        handle = self._require_open()
        if index < 0:
            return False
        return bool(self._lib.list_delete(handle, index) != 0)

    def size(self) -> int:
        handle = self._require_open()
        return int(self._lib.list_size(handle))

    def get(self, index: int) -> Optional[str]:
        handle = self._require_open()
        if index < 0 or index >= self.size():
            return None
        n = self._lib.list_get(handle, index)
        if n == 0:
            return ""
        ptr = self._lib.list_get_out_ptr(handle)
        if not ptr:
            return ""
        return ctypes.string_at(ptr, n).decode("utf-8")

    def encode_delta(self) -> bytes:
        handle = self._require_open()
        n = self._lib.list_encode_delta(handle)
        if n == 0:
            return b""
        ptr = self._lib.list_get_out_ptr(handle)
        if not ptr:
            return b""
        return ctypes.string_at(ptr, n)

    def apply_delta(self, delta: bytes) -> bool:
        handle = self._require_open()
        if not delta:
            return False
        buf = ctypes.create_string_buffer(delta, len(delta))
        return bool(self._lib.list_apply_delta(handle, ctypes.cast(buf, ctypes.c_void_p), len(delta)) != 0)

    def close(self) -> None:
        handle = getattr(self, "_handle", 0)
        if handle != 0:
            self._handle = 0
            finalizer = getattr(self, "_finalizer", None)
            if finalizer is not None and finalizer.alive:
                finalizer()
            else:
                self._lib.list_destroy(handle)

    def __len__(self) -> int:
        return self.size()

    def __getitem__(self, index: int) -> str:
        length = self.size()
        if index < 0:
            index += length
        val = self.get(index)
        if val is None:
            raise IndexError("ZorvList index out of range")
        return val

    def __repr__(self) -> str:
        state = "closed" if self.closed else "open"
        return f"ZorvList(client_id={self._client_id}, state={state})"

    def __enter__(self) -> ZorvList:
        self._require_open()
        return self

    def __exit__(
        self,
        exc_type: Optional[type[BaseException]],
        exc_val: Optional[BaseException],
        exc_tb: Optional[TracebackType],
    ) -> None:
        self.close()

    def __del__(self) -> None:
        self.close()


class MarkSet:
    def __init__(self, client_id: int = 1) -> None:
        self._handle = 0
        self._client_id = client_id
        self._lib = _get_lib()._lib
        handle = self._lib.marks_create(client_id)
        if handle == 0:
            raise RuntimeError("Failed to create MarkSet")
        self._handle = handle
        self._finalizer = weakref.finalize(self, self._lib.marks_destroy, handle)

    @property
    def closed(self) -> bool:
        return self._handle == 0

    def _require_open(self) -> int:
        if self._handle == 0:
            raise RuntimeError("MarkSet is closed")
        return self._handle

    def add_mark(self, start_cid: int, start_clk: int, end_cid: int, end_clk: int, attr: str, value: str) -> None:
        handle = self._require_open()
        ab, vb = attr.encode("utf-8"), value.encode("utf-8")
        self._lib.marks_add_mark(handle, start_cid, start_clk, end_cid, end_clk, ab, len(ab), vb, len(vb))

    def remove_mark(self, start_cid: int, start_clk: int, end_cid: int, end_clk: int, attr: str) -> None:
        handle = self._require_open()
        ab = attr.encode("utf-8")
        self._lib.marks_remove_mark(handle, start_cid, start_clk, end_cid, end_clk, ab, len(ab))

    def get_marks_at(self, doc: ZorvDoc, index: int) -> list[MarkEntry]:
        handle = self._require_open()
        doc_handle = doc._require_open()
        if index < 0:
            return []
        n = self._lib.marks_get_marks_at(handle, doc_handle, index)
        if n == 0:
            return []
        ptr = self._lib.marks_get_out_ptr(handle)
        if not ptr:
            return []
        buf = ctypes.string_at(ptr, n)
        count, pos = _read_varint(buf, 0)
        out: list[MarkEntry] = []
        for _ in range(count):
            s_idx, pos = _read_varint(buf, pos)
            e_idx, pos = _read_varint(buf, pos)
            a_len, pos = _read_varint(buf, pos)
            if a_len > len(buf) - pos:
                raise ValueError("Truncated mark attr")
            attr = buf[pos : pos + a_len].decode("utf-8")
            pos += a_len
            v_len, pos = _read_varint(buf, pos)
            if v_len > len(buf) - pos:
                raise ValueError("Truncated mark value")
            val = buf[pos : pos + v_len].decode("utf-8")
            pos += v_len
            out.append({"start": s_idx, "end": e_idx, "attr": attr, "value": val})
        return out

    def encode(self) -> bytes:
        handle = self._require_open()
        n = self._lib.marks_encode(handle)
        if n == 0:
            return b""
        ptr = self._lib.marks_get_out_ptr(handle)
        if not ptr:
            return b""
        return ctypes.string_at(ptr, n)

    def decode(self, data: bytes) -> bool:
        handle = self._require_open()
        if not data:
            return False
        buf = ctypes.create_string_buffer(data, len(data))
        return bool(self._lib.marks_decode(handle, ctypes.cast(buf, ctypes.c_void_p), len(data)) != 0)

    def close(self) -> None:
        handle = getattr(self, "_handle", 0)
        if handle != 0:
            self._handle = 0
            finalizer = getattr(self, "_finalizer", None)
            if finalizer is not None and finalizer.alive:
                finalizer()
            else:
                self._lib.marks_destroy(handle)

    def __repr__(self) -> str:
        state = "closed" if self.closed else "open"
        return f"MarkSet(client_id={self._client_id}, state={state})"

    def __enter__(self) -> MarkSet:
        self._require_open()
        return self

    def __exit__(
        self,
        exc_type: Optional[type[BaseException]],
        exc_val: Optional[BaseException],
        exc_tb: Optional[TracebackType],
    ) -> None:
        self.close()

    def __del__(self) -> None:
        self.close()


class AsyncZorvSession:
    """High-level `asyncio` collaborative session managing a document and metadata map.

    Supports `async with` lifecycle management, non-blocking FFI delta application
    (direct, batched, and queued with `enqueue_delta` / `flush`), and leak-safe
    cleanup of all underlying native handles on exit.
    """

    def __init__(
        self,
        client_id: int = 1,
        *,
        room_id: str = "default",
        initial_text: Optional[str] = None,
    ) -> None:
        if not room_id or not room_id.strip():
            raise ValueError("room_id must be a non-empty string")
        self._client_id = client_id
        self._room_id = room_id
        self._initial_text = initial_text
        self._doc = AsyncZorvDoc(client_id=client_id)
        try:
            self._meta = ZorvMap(client_id=client_id)
        except Exception:
            self._doc._doc.close()
            raise
        self._meta_lock = asyncio.Lock()
        self._queue: asyncio.Queue[bytes] = asyncio.Queue()
        self._applied_deltas = 0
        self._applied_ops = 0
        self._closed = False
        self._initialized = False

    @property
    def client_id(self) -> int:
        return self._client_id

    @property
    def room_id(self) -> str:
        return self._room_id

    @property
    def closed(self) -> bool:
        return self._closed or self._doc.closed or self._meta.closed

    @property
    def doc(self) -> AsyncZorvDoc:
        self._require_open()
        return self._doc

    def _require_open(self) -> None:
        if self.closed:
            raise RuntimeError("AsyncZorvSession is closed")

    async def _ensure_initialized(self) -> None:
        if not self._initialized:
            self._initialized = True
            if self._initial_text:
                await self._doc.insert(0, self._initial_text)

    async def insert(self, index: int, text: str) -> bytes:
        self._require_open()
        await self._ensure_initialized()
        return await self._doc.insert(index, text)

    async def delete(self, index: int, length: int) -> bytes:
        self._require_open()
        await self._ensure_initialized()
        return await self._doc.delete(index, length)

    async def get_text(self) -> str:
        self._require_open()
        await self._ensure_initialized()
        return await self._doc.get_text()

    async def get_state_vector(self) -> bytes:
        self._require_open()
        await self._ensure_initialized()
        return await self._doc.get_state_vector()

    async def encode_delta(self, remote_sv: bytes = b"") -> bytes:
        self._require_open()
        await self._ensure_initialized()
        return await self._doc.encode_delta(remote_sv)

    async def apply_delta(self, delta: bytes) -> int:
        self._require_open()
        await self._ensure_initialized()
        applied = await self._doc.apply_delta(delta)
        self._applied_deltas += 1
        self._applied_ops += applied
        return applied

    async def apply_deltas(self, deltas: Iterable[bytes]) -> int:
        """Apply an iterable of binary deltas non-blockingly and return total ops applied."""
        self._require_open()
        await self._ensure_initialized()
        total = 0
        for delta in deltas:
            total += await self.apply_delta(delta)
            await asyncio.sleep(0)
        return total

    async def enqueue_delta(self, delta: bytes) -> None:
        """Queue an inbound delta for deferred non-blocking application via `flush()`."""
        self._require_open()
        await self._queue.put(delta)

    async def flush(self) -> int:
        """Drain and apply all queued deltas non-blockingly, returning total ops applied."""
        self._require_open()
        await self._ensure_initialized()
        total = 0
        while not self._queue.empty():
            delta = self._queue.get_nowait()
            try:
                total += await self.apply_delta(delta)
            finally:
                self._queue.task_done()
            await asyncio.sleep(0)
        return total

    async def sync_with(self, other: AsyncZorvSession) -> SyncResult:
        """Flush pending deltas on both sessions and perform bidirectional state-vector sync."""
        self._require_open()
        other._require_open()
        await asyncio.gather(self.flush(), other.flush())
        result = await self._doc.sync_with(other._doc)
        if result.received_ops > 0:
            self._applied_deltas += 1
            self._applied_ops += result.received_ops
        if result.sent_ops > 0:
            other._applied_deltas += 1
            other._applied_ops += result.sent_ops
        return result

    async def undo(self) -> bytes:
        self._require_open()
        await self._ensure_initialized()
        return await self._doc.undo()

    async def redo(self) -> bytes:
        self._require_open()
        await self._ensure_initialized()
        return await self._doc.redo()

    async def set_meta(self, key: str, value: str) -> None:
        self._require_open()
        async with self._meta_lock:
            await asyncio.to_thread(self._meta.set, key, value)

    async def get_meta(self, key: str) -> Optional[str]:
        self._require_open()
        async with self._meta_lock:
            return await asyncio.to_thread(self._meta.get, key)

    async def delete_meta(self, key: str) -> None:
        self._require_open()
        async with self._meta_lock:
            await asyncio.to_thread(self._meta.delete, key)

    async def encode_meta_delta(self) -> bytes:
        self._require_open()
        async with self._meta_lock:
            return await asyncio.to_thread(self._meta.encode_delta)

    async def apply_meta_delta(self, delta: bytes) -> bool:
        self._require_open()
        async with self._meta_lock:
            return await asyncio.to_thread(self._meta.apply_delta, delta)

    async def stats(self) -> SessionStats:
        self._require_open()
        text = await self.get_text()
        return SessionStats(
            applied_deltas=self._applied_deltas,
            applied_ops=self._applied_ops,
            pending_deltas=self._queue.qsize(),
            text_length=len(text),
        )

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            await self._doc.close()
        finally:
            async with self._meta_lock:
                await asyncio.to_thread(self._meta.close)

    def __repr__(self) -> str:
        state = "closed" if self.closed else "open"
        return f"AsyncZorvSession(client_id={self._client_id}, room_id={self._room_id!r}, state={state})"

    async def __aenter__(self) -> AsyncZorvSession:
        self._require_open()
        await self._ensure_initialized()
        return self

    async def __aexit__(
        self,
        exc_type: Optional[type[BaseException]],
        exc_val: Optional[BaseException],
        exc_tb: Optional[TracebackType],
    ) -> None:
        if exc_type is None and not self._closed:
            await self.flush()
        await self.close()


@asynccontextmanager
async def open_async_session(
    client_id: int = 1,
    *,
    room_id: str = "default",
    initial_text: Optional[str] = None,
) -> AsyncIterator[AsyncZorvSession]:
    """Async context manager that opens an `AsyncZorvSession` and closes all handles on exit."""
    session = AsyncZorvSession(client_id=client_id, room_id=room_id, initial_text=initial_text)
    async with session:
        yield session

