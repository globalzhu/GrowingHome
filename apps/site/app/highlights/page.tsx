import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { moments } from "./data";
import Reel from "./reel";

export const metadata: Metadata = {
  title: "精彩瞬间",
  description: "上下滑动，看一段住户的日常，再去认识它。",
  referrer: "no-referrer",
};

export default async function Highlights({
  searchParams,
}: {
  searchParams: Promise<{ pet?: string }>;
}) {
  const { pet } = await searchParams;
  if (pet && (typeof pet !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/.test(pet)))
    notFound();
  const page = await moments(pet).catch(() => null);
  return <Reel key={pet || "all"} initial={page} pet={pet} />;
}
