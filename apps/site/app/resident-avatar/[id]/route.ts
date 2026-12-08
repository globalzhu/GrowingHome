import { z } from "zod";

const headers = {
  "Cache-Control": "private, no-store, max-age=0",
  "X-Content-Type-Options": "nosniff",
  "Cross-Origin-Resource-Policy": "same-origin",
};
// Bypass image optimization and persistent asset caches. Retiring a photo
// invalidates the old URL at the source, including for direct image requests.
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  if (!z.uuid().safeParse(id).success)
    return new Response(null, { status: 404, headers });
  try {
    const source = new URL(
      "/api/v1/public/resident-photos/" + id,
      process.env.GH_API_ORIGIN ?? "http://127.0.0.1:4100",
    );
    const response = await fetch(source, {
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(6000),
    });
    if (response.status === 404)
      return new Response(null, { status: 404, headers });
    if (!response.ok) throw Error();
    const { image_base64 } = await response.json();
    if (
      typeof image_base64 !== "string" ||
      image_base64.length > 2800000 ||
      !image_base64.startsWith("/9j/")
    )
      throw Error();
    const image = Buffer.from(image_base64, "base64");
    if (image.at(-2) !== 255 || image.at(-1) !== 217) throw Error();
    return new Response(new Uint8Array(image), {
      headers: { ...headers, "Content-Type": "image/jpeg" },
    });
  } catch {
    return new Response(null, { status: 502, headers });
  }
}
