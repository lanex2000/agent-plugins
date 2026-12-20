# tools_cache.py —— 轻量有界 LRU + TTL 内存缓存(零第三方依赖)
# 做什么:为 astr-tools 的只读 OneBot 查询、网页搜索/抓取、归档库探针提供短窗 TTL 缓存
# 入口:TTLCache(get/set/invalidate_prefix/clear/stats)
# 判据:python3 -m compileall -q astr-tools 通过；LRU 淘汰、TTL 过期、前缀失效冒烟测试全绿
# 依赖:collections(OrderedDict)、threading(Lock)、time(monotonic)
# 被谁用:tools_napcat.py、tools_search.py、tools_probe.py
# 不许做:不引入第三方依赖、不写盘、不发网络
"""轻量有界 LRU + TTL 缓存(OrderedDict + time.monotonic，线程安全)。"""

from collections import OrderedDict
import threading
import time


class TTLCache:
    """有界 LRU + TTL 缓存：超时惰性过期，满容量淘汰最久未用项，支持按前缀失效。"""

    # === 缓存初始化 ===
    def __init__(self, max_items: int = 64, default_ttl: float = 30.0, *, clock=time.monotonic):
        self._max_items = max(1, int(max_items))
        self._default_ttl = max(0.0, float(default_ttl))
        self._clock = clock
        self._data = OrderedDict()
        self._lock = threading.Lock()
        self._hits = 0
        self._misses = 0
        self._evictions = 0
        self._expired = 0

    # === 读写与过期清理 ===
    def get(self, key, default=None):
        """命中且未过期时刷新 LRU 位置并返回值；否则返回 default。"""
        now = self._clock()
        with self._lock:
            entry = self._data.get(key)
            if entry is None:
                self._misses += 1
                return default
            exp, val = entry
            if exp <= now:
                del self._data[key]
                self._expired += 1
                self._misses += 1
                return default
            self._data.move_to_end(key)
            self._hits += 1
            return val

    def set(self, key, value, ttl=None) -> None:
        """写入缓存并刷新 LRU 位置；ttl<=0 时删除已有项且不写入。"""
        ttl_s = self._default_ttl if ttl is None else float(ttl)
        with self._lock:
            if ttl_s <= 0.0:
                self._data.pop(key, None)
                return
            exp = self._clock() + ttl_s
            if key in self._data:
                self._data[key] = (exp, value)
                self._data.move_to_end(key)
                return
            self._data[key] = (exp, value)
            while len(self._data) > self._max_items:
                self._data.popitem(last=False)
                self._evictions += 1

    # === 失效与统计 ===
    def invalidate_prefix(self, prefix: str) -> int:
        """按字符串前缀（兼容 str 键与首元素为 str 的 tuple 键）立即失效并返回清除条数。"""
        pfx = str(prefix or "")
        if not pfx:
            return 0
        with self._lock:
            dead = [
                k for k in self._data
                if (isinstance(k, str) and k.startswith(pfx))
                or (isinstance(k, tuple) and k and isinstance(k[0], str) and k[0].startswith(pfx))
            ]
            for k in dead:
                del self._data[k]
            return len(dead)

    def clear(self) -> None:
        """清空全部缓存项。"""
        with self._lock:
            self._data.clear()

    def stats(self) -> dict:
        """返回当前缓存状态与命中统计（同时清理已过期条目）。"""
        now = self._clock()
        with self._lock:
            dead = [k for k, (exp, _v) in self._data.items() if exp <= now]
            for k in dead:
                del self._data[k]
                self._expired += 1
            return {
                "size": len(self._data),
                "max_items": self._max_items,
                "hits": self._hits,
                "misses": self._misses,
                "evictions": self._evictions,
                "expired": self._expired,
            }
