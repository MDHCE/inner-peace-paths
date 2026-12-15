import { createContext, useContext } from "react";

export interface SiteConfig {
  key: "zuglo";
  apiBase: string;   // "/api"
  basePath: string;  // "/"
  therapistRoute: string; // "/szakemberek"
}

const SiteContext = createContext<SiteConfig>({
  key: "zuglo",
  apiBase: "/api",
  basePath: "/",
  therapistRoute: "/szakemberek",
});

export const useSite = () => useContext(SiteContext);
export default SiteContext;
