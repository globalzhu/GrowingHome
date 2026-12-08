export type Moment = {
  id: string;
  pet: string;
  name: string;
  kind: "meal" | "play" | "activity" | "stretch" | "receipt";
  title: string;
  poster: string;
  video_url: string;
  low_url: string;
  duration_ms: number;
  published_ms: number;
};
export type Feed = { items: Moment[]; next_cursor: string | null };

export async function moments(pet?: string, cursor?: string): Promise<Feed> {
  const url = new URL(
    "/api/v1/highlights",
    process.env.GH_API_ORIGIN ?? "http://127.0.0.1:4100",
  );
  if (pet) url.searchParams.set("pet", pet);
  if (cursor) url.searchParams.set("cursor", cursor);
  const response = await fetch(url, {
    cache: "no-store",
    signal: AbortSignal.timeout(6000),
  });
  if (!response.ok) throw Error("Highlights unavailable");
  const page: Feed = await response.json();
  if (!Array.isArray(page.items)) throw Error("Invalid feed");
  return page;
}
