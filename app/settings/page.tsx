import { SettingsPage } from "@/components/settings/SettingsPage";

export const metadata = {
  title: "Settings · Database Agent",
};

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { tab, connector } = await searchParams;
  const text = (value: string | string[] | undefined) => (typeof value === "string" ? value : undefined);
  return <SettingsPage initialTab={text(tab)} signInResult={text(connector)} />;
}
