import { DatabaseMappingPage } from "@/components/database-mapping/DatabaseMappingPage";

export const metadata = {
  title: "Database Mapping · Database Agent",
};

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { tab, connector, company } = await searchParams;
  const text = (value: string | string[] | undefined) => (typeof value === "string" ? value : undefined);
  return <DatabaseMappingPage initialTab={text(tab)} signInResult={text(connector)} initialCompanyId={text(company)} />;
}
