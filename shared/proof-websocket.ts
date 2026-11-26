import assert from "node:assert/strict";

// In a proof process only: blackhole replies from one real socket until a
// second connection observes the commit, then close it to trigger SDK replay.
export function dropProofReply() {
  const Original = globalThis.WebSocket;
  let socket: WebSocket | undefined;
  let dropping = false;
  let suppressed = 0;
  globalThis.WebSocket = class extends Original {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      socket = this;
      this.addEventListener("message", (event) => {
        if (!dropping || this !== socket) return;
        event.stopImmediatePropagation();
        suppressed++;
      });
    }
  };
  return {
    arm() {
      assert.equal(socket?.readyState, Original.OPEN);
      dropping = true;
    },
    cut() {
      assert.ok(suppressed > 0, "the real server sent at least one suppressed frame");
      socket!.close(4000, "isolated lost reply proof");
    },
    restore() {
      dropping = false;
      globalThis.WebSocket = Original;
    },
  };
}
