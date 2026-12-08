import { moments } from "../data";

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const pet = params.get("pet") || undefined;
  const cursor = params.get("cursor") || undefined;
  const headers = { "Cache-Control": "private, no-store, max-age=0" };
  if (
    (pet && !/^[a-zA-Z0-9_-]{1,80}$/.test(pet)) ||
    (cursor && cursor.length > 512)
  )
    return Response.json({ error: "invalid_filter" }, { status: 400, headers });
  try {
    return Response.json(await moments(pet, cursor), { headers });
  } catch {
    return Response.json({ error: "unavailable" }, { status: 503, headers });
  }
}
