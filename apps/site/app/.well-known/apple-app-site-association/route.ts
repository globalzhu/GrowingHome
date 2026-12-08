export const dynamic = "force-dynamic";
export async function GET() {
  const id = process.env.GH_APP_ID;
  if (!id || !/^[A-Z0-9]{10}\.[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(id)) {
    return new Response(null, {
      status: 404,
      headers: { "Cache-Control": "no-store" },
    });
  }
  return Response.json(
    {
      applinks: {
        details: [{ appIDs: [id], components: [{ "/": "/share/*" }] }],
      },
      webcredentials: { apps: [id] },
    },
    { headers: { "Cache-Control": "public,max-age=300" } },
  );
}
