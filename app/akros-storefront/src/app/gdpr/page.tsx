import type { Metadata } from "next";
import { getBrand } from "@/brand";
import { SimpleContentPage } from "@/components/simple-content-page";
import { contentLocale } from "@/content/locale";
import { privacyPage } from "@/content/pages";
import { getDictionary } from "@/ontos/active-market";

export const generateMetadata = async (): Promise<Metadata> => {
  const page = privacyPage[await contentLocale()](getBrand().name);
  return { title: page.title };
};

const PrivacyPage = async () => {
  const [locale, { header }] = await Promise.all([contentLocale(), getDictionary()]);
  const page = privacyPage[locale](getBrand().name);
  return (
    <SimpleContentPage
      homeLabel={header.home}
      lead={page.lead}
      sections={page.sections}
      title={page.title}
    />
  );
};

export default PrivacyPage;
