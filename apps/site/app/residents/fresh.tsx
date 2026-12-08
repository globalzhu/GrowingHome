"use client";
import { useEffect } from "react";
import { useRouter } from "next/navigation";

// A page restored by the browser can predate a withdrawn record or a move.
export function FreshRecords() {
  const router = useRouter();
  useEffect(() => {
    function show(e: PageTransitionEvent) {
      if (e.persisted) window.location.reload();
    }
    function visible() {
      if (document.visibilityState === "visible") router.refresh();
    }
    window.addEventListener("pageshow", show);
    document.addEventListener("visibilitychange", visible);
    return () => {
      window.removeEventListener("pageshow", show);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [router]);
  return null;
}
