## 2026-12-02: Fewer reconnects; the relay's daily pause shows when it ends

- A desktop browser no longer reconnects every time it re-estimates the network speed; only a real network switch does, and repeated switches back off.
- Reconnecting keeps the relay connection that waits for a device that is away, instead of opening a new one each time.
- When the relay pauses sync for your network for the day, the sync status says "Sync paused by the relay until" a time, and the device tries again then by itself.
