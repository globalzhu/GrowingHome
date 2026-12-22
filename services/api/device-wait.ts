import type { Response } from "express";

// The single ECS writer serializes transactions. Subscribe before releasing
// the transaction, signal only after commit, and always await outside it.
// A missed signal (e.g. a restart) only costs one normal polling interval.
export class DeviceWait {
  private pending = new Map<string, (value?: string) => void>();

  private listen(key: string, res: Response, ms: number) {
    // At most one open response per collector or switch request. A retry
    // releases its predecessor without indicating a command or a receipt.
    this.pending.get(key)?.();
    return new Promise<string | undefined>((resolve) => {
      if (res.destroyed) return resolve(undefined);
      const finish = (value?: string) => {
        clearTimeout(timer);
        res.off("close", finish);
        this.pending.delete(key);
        resolve(value);
      };
      const timer = setTimeout(finish, ms);
      res.once("close", finish);
      this.pending.set(key, finish);
    });
  }

  idle(device: "power" | "feeder", kit: string, res: Response) {
    return this.listen(device + ":" + kit, res, 5000);
  }

  wake(device: "power" | "feeder", kit: string) {
    this.pending.get(device + ":" + kit)?.("wake");
  }

  receipt(id: string, res: Response) {
    return this.listen("receipt:" + id, res, 1500);
  }

  settle(id: string, status: string) {
    this.pending.get("receipt:" + id)?.(status);
  }
}
