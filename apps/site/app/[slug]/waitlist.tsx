"use client";
import { useState } from "react";
export default function Waitlist() {
  const [msg, set] = useState("");
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        const email = new FormData(e.currentTarget).get("email");
        try {
          const r = await fetch("/api/v1/public/waitlist", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email }),
          });
          set(
            r.ok ? "已经登记。谢谢你的耐心等待。" : "登记未成功，请检查邮箱。",
          );
        } catch {
          set("网络未连接，请稍后再试。");
        }
      }}
    >
      <label>
        Android 候补名单
        <br />
        <input
          name="email"
          type="email"
          autoComplete="email"
          required
          placeholder="you@example.com"
        />
      </label>{" "}
      <button>登记邮箱</button>
      <p role="status">{msg}</p>
    </form>
  );
}
