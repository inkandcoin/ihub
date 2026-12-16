"""Per-plugin serialization for host-triggered callbacks.

A plugin's ``status()`` probe (called by ``/api/tools``) and its wall ``fetch`` hook (called by
``/api/dashboard/cells``) often share one scanner/cache. Running them at the same time on a cold
process made both pay for the same expensive init (measured: two concurrent token-ledger log scans
turned a ~9 s cold start into >30 s). The host calls both faces through one lock per plugin id so
the second call reuses what the first one cached; different plugins still run in parallel.
"""

from __future__ import annotations

import threading

_LOCKS: dict[str, threading.RLock] = {}
_GUARD = threading.Lock()


def lock_for(plugin_id: str) -> threading.RLock:
    """The re-entrant lock that serializes this plugin's host-triggered callbacks."""
    with _GUARD:
        lock = _LOCKS.get(plugin_id)
        if lock is None:
            lock = _LOCKS[plugin_id] = threading.RLock()
        return lock
