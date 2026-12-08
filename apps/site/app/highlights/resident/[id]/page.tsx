import { ResidentStory } from "../../../residents/story";

export const metadata = { title: "住户档案", robots: { noarchive: true } };
export default async function HighlightResident({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return (
    <ResidentStory
      id={id}
      path={"/highlights/resident/" + encodeURIComponent(id)}
    />
  );
}
